import {
  AuthConfig,
  authProviders,
  resolveJwtProviders,
  DB_SESSION_AUTH_DEFAULTS,
  Entity,
  PERMISSION_OPERATIONS,
  PermissionOperation,
  RelationshipMap,
  ScopeOptions,
  isDbSessionAuth,
  ResolvedJwtAuth,
} from "./types";
import pluralize from "pluralize";
import { snakeCase } from "./utils/casing";
import { isUuidGenerator } from "./utils/field";
import { OnDelete, onDeleteOf } from "./types/relationship";
import {
  getRelationshipForTemplate,
  getRelationshipIdField,
  getRelationshipName,
} from "./utils/relationships/parse";

/**
 * Represents a scope field configuration for template rendering
 */
export interface ScopeFieldConfig {
  field: string;
  contextKey: string;
  direct: boolean;
  path?: string;
  /**
   * Nested paths only, set when the relationship map is given: the entity's
   * foreign key to the first hop (taskId), the entity it points to (Task),
   * and the rest of the path on that entity (workspaceId).
   */
  fkField?: string;
  parentEntity?: string;
  parentPath?: string;
  /**
   * Direct fields, TypeScript only: how a list of allowed values compares
   * with the column (apsoai/cli#293), and whether the database computes it.
   */
  kind?: ScopeColumnKind;
  generated?: boolean;
  /** A scope on an id: whose id it is, from scopeOptions.idIs. */
  idIs?: ScopeOptions["idIs"];
}

/**
 * How a list of allowed values for a scopeBy field compares with its column.
 * Integers and UUIDs compare in canonical form. Decimals fail closed because
 * Postgres rounds them. Other types compare as text.
 */
export type ScopeColumnKind = "integer" | "decimal" | "uuid" | "text";

/**
 * The kind of a direct scopeBy column and whether the database computes its
 * value: a declared field by its type, the id by primaryKeyType, and a
 * many-to-one foreign key by the id of the entity it points at.
 */
export function scopeColumnOf(
  entityName: string,
  field: string,
  entities: Entity[],
  relationshipMap?: RelationshipMap
): { kind: ScopeColumnKind; generated: boolean } {
  const entity = entities.find((e) => e.name === entityName);
  const declared = entity?.fields?.find((f) => f.name === field);
  if (declared) {
    const type = declared.type as string;
    const kind: ScopeColumnKind =
      type === "integer" || type === "uuid"
        ? type
        : ["decimal", "float", "numeric"].includes(type)
          ? "decimal"
          : "text";
    return { kind, generated: Boolean(declared.generated) };
  }
  if (field === "id" && entity && !entity.fields?.some((f) => f.primary)) {
    const type = entity.primaryKeyType ?? "serial";
    // Match the entity template: a uuid id is generated only when it is a
    // PrimaryGeneratedColumn (no default) or carries @Generated('uuid'). With
    // primaryKeyDefault null, or a default that is not a uuid generator, the
    // client chooses the id and TypeORM stores the checked value.
    const uuidGenerated =
      entity.primaryKeyDefault !== null &&
      (!entity.primaryKeyDefault || isUuidGenerator(entity.primaryKeyDefault));
    return {
      kind: type === "serial" || type === "bigserial" ? "integer" : type,
      generated: type === "uuid" ? uuidGenerated : type !== "text",
    };
  }
  const relation = (relationshipMap?.[entityName] ?? []).find(
    (r) => (r.type === "ManyToOne" || r.type === "OneToOne") && getRelationshipIdField(r) === field
  );
  // The id field is never a foreign key, so this looks up one level only.
  if (relation) {
    return { kind: scopeColumnOf(relation.name, "id", entities, relationshipMap).kind, generated: false };
  }
  return { kind: "text", generated: false };
}

/**
 * Represents a scoped entity configuration for template rendering
 */
export interface ScopedEntityConfig {
  name: string;
  routeName: string;
  repoName: string;
  scopes: ScopeFieldConfig[];
  bypassRoles: string[];
}

/**
 * Default scope options when not specified
 */
const DEFAULT_SCOPE_OPTIONS: Required<Omit<ScopeOptions, "idIs">> = {
  bypassRoles: [],
};

/** scopeOptions keys that no longer exist, and what `apso generate` says about each. */
const REMOVED_SCOPE_OPTIONS: Record<string, string> = {
  injectOnCreate:
    "The tenant on a create always comes from the caller, never from the request body. A service caller (API key) can set any tenant.",
  enforceOn:
    "Every read and write of a tenant-scoped entity by a user caller is limited to the caller's tenant, on every operation. A caller that works across tenants is a service caller (API key).",
};

/**
 * One error per removed scopeOptions key an entity still sets. `apso generate`
 * and `apso schema validate` both refuse it.
 */
export function removedScopeOptionErrors(entities: Entity[]): string[] {
  return entities.flatMap((entity) =>
    Object.entries(REMOVED_SCOPE_OPTIONS)
      .filter(([key]) => (entity.scopeOptions as Record<string, unknown> | undefined)?.[key] !== undefined)
      .map(([key, why]) => `${entity.name}.scopeOptions.${key} is no longer an option; remove it. ${why}`)
  );
}

/**
 * Every valid direct scopeBy key on an entity: foreign keys of owning links
 * (with to_name applied), the generated id (when no custom primary key exists),
 * and declared fields.
 */
function entityScopeKeys(
  entity: Entity,
  entities: Entity[],
  relationshipMap?: RelationshipMap
): string[] {
  const rels = getRelationshipForTemplate(
    entity.name,
    relationshipMap?.[entity.name] ?? [],
    entities
  );
  const fkKeys = rels
    .filter((r) => r.type === "ManyToOne" || (r.type === "OneToOne" && r.joinTable))
    .map((r) => r.camelCasedId);
  const hasCustomPk =
    Boolean(entity.fields?.some((f) => f.primary)) ||
    rels.some((r) => r.primary && (r.type === "ManyToOne" || (r.type === "OneToOne" && r.joinTable)));
  const fieldNames = (entity.fields ?? []).map((f) => f.name);
  return [...new Set([...fkKeys, ...(hasCustomPk ? [] : ["id"]), ...fieldNames])];
}

/**
 * Refuse a scopeBy value that does not exist on the entity (or on the final
 * parent for a dotted path). Covers direct keys, paths through parents, and
 * lists in scopeBy.
 */
export function scopeFieldErrors(
  entities: Entity[],
  relationshipMap?: RelationshipMap
): string[] {
  const byName = new Map(entities.map((e) => [e.name, e]));
  const errors: string[] = [];
  for (const entity of entities) {
    if (!entity.scopeBy) continue;
    const scopes = Array.isArray(entity.scopeBy) ? entity.scopeBy : [entity.scopeBy];
    for (const scope of scopes) {
      if (!scope.includes(".")) {
        const keys = entityScopeKeys(entity, entities, relationshipMap);
        if (!keys.includes(scope)) {
          errors.push(
            `${entity.name}.scopeBy "${scope}" is not a field or foreign key on ${entity.name}. Available keys: ${keys.join(", ")}.`
          );
        }
        continue;
      }
      const parts = scope.split(".");
      let current: Entity | undefined = entity;
      let broken = false;
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i];
        const rels = getRelationshipForTemplate(
          current.name,
          relationshipMap?.[current.name] ?? [],
          entities
        );
        const rel = rels.find(
          (r) => r.type === "ManyToOne" && r.relationshipName === seg
        );
        if (!rel) {
          const links = rels
            .filter((r) => r.type === "ManyToOne")
            .map((r) => r.relationshipName);
          errors.push(
            `${entity.name}.scopeBy "${scope}": "${seg}" is not a ManyToOne relationship on ${current.name}.${
              links.length > 0 ? ` Available links: ${links.join(", ")}.` : ""
            }`
          );
          broken = true;
          break;
        }
        current = byName.get(rel.name);
        if (!current) {
          broken = true;
          break;
        }
      }
      if (broken || !current) continue;
      const last = parts[parts.length - 1];
      const keys = entityScopeKeys(current, entities, relationshipMap);
      if (!keys.includes(last)) {
        errors.push(
          `${entity.name}.scopeBy "${scope}": "${last}" is not a field or foreign key on ${current.name}. Available keys on ${current.name}: ${keys.join(", ")}.`
        );
      }
    }
  }
  return errors;
}

/**
 * A scope on "id", or on a path that ends in ".id", does not say whose id it
 * is, so scopeOptions.idIs must. One error per entity that leaves it out while
 * the API has sign-in, gives another value, or sets it with no scope on an id.
 * One value cannot name two IDs, so more than one scope on an id is an error.
 */
export function idScopeErrors(entities: Entity[], hasAuth: boolean): string[] {
  return entities.flatMap((entity) => {
    const idScopes = [entity.scopeBy ?? []].flat().filter((s) => s.split(".").pop() === "id");
    const scope = idScopes[0];
    const idIs = entity.scopeOptions?.idIs;
    if (idIs !== undefined && !scope)
      return [`${entity.name}.scopeOptions.idIs is only for a scopeBy that is "id" or ends in ".id"; remove it.`];
    if (hasAuth && idScopes.length > 1)
      return [
        `${entity.name}.scopeBy has more than one scope on an id (${idScopes.map((s) => `"${s}"`).join(", ")}), and scopeOptions.idIs can name only one ID. ` +
          'Use the link keys instead: "userId" for the caller\'s user ID, "organizationId" for the caller\'s tenant ID.',
      ];
    if (!scope || idIs === "user" || idIs === "tenant" || (idIs === undefined && !hasAuth)) return [];
    const line = (value: string) => `"scopeOptions": ${JSON.stringify({ ...entity.scopeOptions, idIs: value })}`;
    return [
      `${entity.name}.scopeBy "${scope}" must say which ID it means. Add this line to ${entity.name}: ` +
        `${line("user")} for the caller's user ID, or ${line("tenant")} for the caller's tenant ID.`,
    ];
  });
}

/** What the last name of a scopeBy path is compared with: scopeOptions.idIs decides for an id. */
const contextKeyOf = (name: string, idIs?: ScopeOptions["idIs"]): string =>
  name === "id" && idIs ? (idIs === "user" ? "userId" : "workspaceId") : name;

/**
 * Parses scopeBy configuration and returns structured scope fields.
 */
function parseScopeBy(scopeBy: string | string[], idIs?: ScopeOptions["idIs"]): ScopeFieldConfig[] {
  const scopes = Array.isArray(scopeBy) ? scopeBy : [scopeBy];

  return scopes.map((scope) => {
    const isDirect = !scope.includes(".");
    const field = isDirect ? scope : scope.split(".")[0];
    const last = isDirect ? scope : scope.split(".").pop()!;

    return {
      field,
      contextKey: contextKeyOf(last, idIs),
      direct: isDirect,
      path: isDirect ? undefined : scope,
      ...(last === "id" && idIs ? { idIs } : {}),
    };
  });
}

export function toRouteName(entityName: string): string {
  return pluralize(entityName).toLowerCase();
}

function toRepoName(entityName: string): string {
  const camelCase = entityName.charAt(0).toLowerCase() + entityName.slice(1);
  return `${camelCase}Repository`;
}

/**
 * A nested path's first segment must be a ManyToOne relationship of the
 * entity: its foreign key is what list queries filter on.
 */
function resolveNestedScope(
  entityName: string,
  scope: ScopeFieldConfig,
  relationshipMap: RelationshipMap
): ScopeFieldConfig {
  if (scope.direct || !scope.path) return scope;
  const relation = (relationshipMap[entityName] ?? []).find(
    (r) => r.type === "ManyToOne" && getRelationshipName(r) === scope.field
  );
  if (!relation)
    throw new Error(
      `${entityName}.scopeBy "${scope.path}": "${scope.field}" must be a many-to-one relationship of ${entityName}`
    );
  return {
    ...scope,
    fkField: getRelationshipIdField(relation),
    parentEntity: relation.name,
    parentPath: scope.path.split(".").slice(1).join("."),
  };
}

/**
 * Extracts scoped entity configurations from all entities. Pass the
 * relationship map to resolve nested paths to their foreign keys.
 */
export function getScopedEntities(
  entities: Entity[],
  relationshipMap?: RelationshipMap
): ScopedEntityConfig[] {
  return entities
    .filter((entity) => entity.scopeBy)
    .map((entity) => {
      const options = { ...DEFAULT_SCOPE_OPTIONS, ...entity.scopeOptions };
      const scopes = parseScopeBy(entity.scopeBy!, options.idIs);

      return {
        name: entity.name,
        routeName: toRouteName(entity.name),
        repoName: toRepoName(entity.name),
        scopes: relationshipMap
          ? scopes.map((s) => resolveNestedScope(entity.name, s, relationshipMap))
          : scopes,
        bypassRoles: options.bypassRoles,
      };
    });
}

/**
 * Checks if any entities have scopeBy configured.
 */
export function hasScopedEntities(entities: Entity[]): boolean {
  return entities.some((entity) => entity.scopeBy);
}

/**
 * True when the entity is appendOnly: its rows can be added and read, never
 * changed or removed. Only the boolean true turns it on. Any other value
 * that is not false is an error, so a typo such as "true" cannot silently
 * keep the update and delete routes.
 * @param {Entity} entity - The .apsorc entity
 * @returns {boolean} True when the entity sets appendOnly to true
 */
export function isAppendOnly(entity: Entity): boolean {
  const value: unknown = entity.appendOnly;
  if (value === undefined || value === false) return false;
  if (value === true) return true;
  throw new Error(`${entity.name}.appendOnly must be true or false`);
}

/** The operations an appendOnly entity does not have. */
const APPEND_ONLY_REMOVED: PermissionOperation[] = ["update", "delete"];

/** Foreign key actions that change or remove rows. */
const ROW_CHANGING_RULES = new Set(["CASCADE", "SET NULL", "SET DEFAULT"]);

/**
 * Throws when a foreign key can change or remove appendOnly rows. The
 * relationship map holds each ManyToOne on the entity with the key, whether
 * the .apsorc declares it there or as the parent's OneToMany.
 * @param {Entity[]} entities - The .apsorc entities
 * @param {RelationshipMap} relationshipMap - The parsed relationships
 * @returns {void}
 */
export function checkAppendOnly(entities: Entity[], relationshipMap: RelationshipMap): void {
  for (const entity of entities) {
    if (!isAppendOnly(entity)) continue;
    const checkRule = (target: string, action: "DELETE" | "UPDATE", rule?: OnDelete) => {
      if (rule && ROW_CHANGING_RULES.has(rule)) {
        throw new Error(
          `${entity.name}.appendOnly: the foreign key to ${target} uses ON ${action} ${rule}, which changes or removes ${entity.name} rows. Use RESTRICT or NO ACTION.`
        );
      }
    };
    for (const r of relationshipMap[entity.name] ?? []) {
      // A OneToOne that owns its key is always generated with ON DELETE CASCADE.
      const owned = r.type === "ManyToOne" || (r.type === "OneToOne" && r.join);
      if (!owned) continue;
      checkRule(r.name, "DELETE", r.type === "OneToOne" ? "CASCADE" : onDeleteOf(r));
      checkRule(r.name, "UPDATE", r.onUpdate);
    }
    for (const key of entity.foreignKeys ?? []) {
      checkRule(key.to, "DELETE", key.onDelete);
      checkRule(key.to, "UPDATE", key.onUpdate);
    }
  }
}

/** The permissions error for an appendOnly entity, if it names an operation it does not have. */
const appendOnlyPermissionError = (entity: Entity): string | undefined => {
  const op = APPEND_ONLY_REMOVED.find((o) => entity.permissions?.[o] !== undefined);
  return op
    ? `${entity.name}.permissions.${op}: ${entity.name} is appendOnly, so it has no ${op} route. Remove permissions.${op}.`
    : undefined;
};

/**
 * Every appendOnly problem in a schema, one message per entity, so
 * `apso generate` and `apso schema validate` refuse it before any file is
 * written: a value that is not a boolean, permissions or mcp that name
 * update or delete, and a foreign key with an action that can change its rows.
 * @param {Entity[]} entities - The .apsorc entities
 * @param {RelationshipMap} relationshipMap - The parsed relationships
 * @returns {string[]} One message per problem, empty when there is none
 */
export function appendOnlyErrors(entities: Entity[], relationshipMap: RelationshipMap): string[] {
  const errors: string[] = [];
  const check = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      errors.push((error as Error).message);
    }
  };
  for (const entity of entities) {
    check(() => {
      if (!isAppendOnly(entity)) return;
      const permission = appendOnlyPermissionError(entity);
      if (permission) throw new Error(permission);
      mcpOperations(entity);
    });
  }
  if (errors.length === 0) check(() => checkAppendOnly(entities, relationshipMap));
  return errors;
}

/**
 * Operations an entity exposes as MCP tools, from its `mcp` setting.
 * Empty when the entity has not opted in. An appendOnly entity has no update
 * or delete tool: `true` gives read and create, and a list that names update
 * or delete is an error.
 */
export function mcpOperations(entity: Entity): PermissionOperation[] {
  if (entity.mcp === undefined || entity.mcp === false) return [];
  const appendOnly = isAppendOnly(entity);
  if (entity.mcp === true)
    return PERMISSION_OPERATIONS.filter((op) => !appendOnly || !APPEND_ONLY_REMOVED.includes(op));
  const map = mcpMap(entity);
  const ops = map ? (Object.keys(map) as PermissionOperation[]) : entity.mcp;
  if (!Array.isArray(ops) || ops.some((op) => !PERMISSION_OPERATIONS.includes(op)))
    throw new Error(
      `${entity.name}.mcp must be true or a list of ${PERMISSION_OPERATIONS.join(", ")}, or a map keyed by those operations`
    );
  for (const [op, value] of Object.entries(map ?? {})) {
    if (value !== true && (!Array.isArray(value) || value.some((r) => typeof r !== "string" || !r.trim())))
      throw new Error(`${entity.name}.mcp.${op} must be true or a list of role names`);
  }
  if (appendOnly && ops.some((op) => APPEND_ONLY_REMOVED.includes(op)))
    throw new Error(
      `${entity.name}.mcp: ${entity.name} is appendOnly, so it has no update or delete tool. Remove update and delete from mcp.`
    );
  return [...new Set(ops)];
}

export function mcpMap({ mcp }: Entity) {
  return mcp && typeof mcp === "object" && !Array.isArray(mcp) ? mcp : undefined;
}

/**
 * Better Auth's tables by entity name (any case) and the fields that mark
 * them, so a domain entity that shares a name (a billing Account) is not
 * taken for one. The OAuth provider's tables have names no domain entity
 * would use, so the name is enough.
 */
const BETTER_AUTH_TABLES: Record<string, string[]> = {
  session: ["token"],
  account: ["providerId", "accountId"],
  verification: ["identifier", "value"],
  // Organization plugin: who belongs to which tenant, with which role.
  member: ["role"],
  invitation: ["email", "status"],
  // JWT plugin: the signing keys.
  jwks: ["publicKey", "privateKey"],
  oauthclient: [],
  oauthresource: [],
  oauthclientresource: [],
  oauthrefreshtoken: [],
  oauthaccesstoken: [],
  oauthconsent: [],
  oauthclientassertion: [],
};

/**
 * The entities that store Better Auth's own rows when the better-auth
 * provider is listed: the auth block's session, user and membership
 * (accountUserEntity) entities, and Better Auth's other tables (account,
 * verification, the organization plugin's member and invitation, the JWT
 * plugin's jwks, the OAuth provider's tables). Only a service caller (API
 * key) reaches them: the key guard refuses a signed-in user on their routes,
 * no other entity's controller joins onto them, and they cannot be MCP tools.
 */
export function authEntityNames(entities: Entity[], auth?: AuthConfig): string[] {
  const betterAuth = authProviders(auth).find((a) => isDbSessionAuth(a));
  if (!betterAuth) return [];
  const { sessionEntity, userEntity, accountUserEntity } = {
    ...DB_SESSION_AUTH_DEFAULTS,
    ...betterAuth,
  };
  const named = new Set([sessionEntity, userEntity, accountUserEntity]);
  const found = entities.filter((entity) => {
    const fields = new Set((entity.fields ?? []).map((f) => f.name));
    return (
      named.has(entity.name) ||
      BETTER_AUTH_TABLES[entity.name.toLowerCase()]?.every((f) => fields.has(f))
    );
  });
  const tool = found.find((entity) => mcpOperations(entity).length > 0);
  if (tool)
    throw Object.assign(new Error(
      `${tool.name}.mcp: ${tool.name} is an auth entity, which only a service caller (API key) may call, so it cannot be exposed as MCP tools`
    ), { userError: true });
  return found.map((entity) => entity.name);
}

/**
 * True for a relation that a response must not carry: one from another entity
 * onto an auth entity. Auth entities keep the relations between themselves.
 */
export function hidesRelation(
  entityName: string,
  relatedName: string,
  entities: Entity[],
  auth?: AuthConfig
): boolean {
  const names = authEntityNames(entities, auth);
  return !names.includes(entityName) && names.includes(relatedName);
}

/** The auth entities' route names (sessions), for the key guard. */
export const authEntityRoutes = (entities: Entity[], auth?: AuthConfig): string[] =>
  authEntityNames(entities, auth).map((name) => toRouteName(name));

/**
 * An entity's MCP operations and the names its tools get, the same in every
 * language: list_line_items, get_line_item, create_line_item and so on.
 * Python and Go use this helper and cannot enforce agent role lists yet.
 */
export function mcpToolNames(entity: Entity, _auth?: AuthConfig) {
  const mcp = mcpOperations(entity);
  if (Object.values(mcpMap(entity) ?? {}).some((roles) => Array.isArray(roles)))
    throw new Error(`${entity.name}.mcp: agent role lists require TypeScript with a JWT auth block`);
  return {
    mcp,
    mcpName: snakeCase(entity.name),
    mcpPluralName: snakeCase(pluralize(entity.name)),
  };
}

export function hasPermissions(entities: Entity[]): boolean {
  return entities.some((entity) => entity.permissions);
}

/** One guarded operation: its permission name and the roles that have it by default. */
export interface PermissionRule {
  permission: string;
  roles: string[];
}

/** What the permission guard template needs. */
export interface PermissionConfig {
  /** Additional role lists for agent requests only, keyed by the same route names. */
  agentRoutes?: PermissionConfig["routes"];
  /** Guarded operations by route name (projects). */
  routes: Record<string, Partial<Record<PermissionOperation, PermissionRule>>>;
  /**
   * Read rules a `?join` must satisfy, by relation name (singular and plural).
   * A name shared by relations to different entities must satisfy all of them.
   */
  joins: Record<string, PermissionRule[]>;
  /** The entity whose rows grant permissions to roles at runtime, if declared. */
  grants?: { entity: string; tenantField?: string; agentScope?: DirectScopeField[] };
}

const permissionKey = (entityName: string): string =>
  entityName.charAt(0).toLowerCase() + entityName.slice(1);

/** Operation scopes by route and the list published to the identity provider's clients. */
export function mcpScopeConfig(entities: Entity[]) {
  const byRoute = Object.fromEntries<Record<string, string>>(entities.flatMap((entity) => {
    const operations = mcpOperations(entity);
    return operations.length === 0 ? [] : [
      [toRouteName(entity.name), Object.fromEntries<string>(
        operations.map((operation) => [operation, `${permissionKey(entity.name)}:${operation}`])
      )],
    ];
  }));
  const supported = [...new Set(Object.values(byRoute).flatMap((route) => Object.values(route)))].sort();
  return { byRoute, supported };
}

/**
 * The grants entity, checked so it cannot become an escalation path: its
 * writes must be role-guarded, and in a multi-tenant schema it must be
 * tenant-scoped so a grant made in one tenant does not apply in another.
 */
function resolveGrants(
  entities: Entity[],
  auth: AuthConfig | undefined,
  agentRoleGrants: boolean
): PermissionConfig["grants"] {
  // One grants entity per service, whichever provider signed the caller in.
  const named = [
    ...new Set(authProviders(auth).map((a) => a.permissionEntity).filter(Boolean)),
  ];
  if (named.length > 1)
    throw new Error(
      `auth providers name different permissionEntity values (${named.join(", ")}); a service has one`
    );
  const name = named[0] ?? "RolePermission";
  const entity = entities.find((e) => e.name === name);
  if (!entity) {
    if (named.length > 0)
      throw new Error(`auth.permissionEntity "${name}" is not an entity in .apsorc`);
    return undefined;
  }
  const fields = new Set((entity.fields ?? []).map((f) => f.name));
  for (const field of ["role", "permission"])
    if (!fields.has(field))
      throw new Error(`Entity ${name} needs a "${field}" text field to grant permissions`);
  const writes = entity.permissions ?? {};
  if (!writes.create || !writes.update || !writes.delete)
    throw new Error(
      `${name}.permissions must list roles for create, update and delete; otherwise any signed-in user can grant themselves any permission`
    );
  const scopes = entity.scopeBy ? [entity.scopeBy].flat() : [];
  const tenantField = scopes.find((s) => !s.includes("."));
  if (!tenantField && entities.some((e) => e !== entity && e.scopeBy))
    throw Object.assign(new Error(
      `${name} needs a direct scopeBy field: this schema is tenant-scoped, and an unscoped grant would apply in every tenant`
    ), { userError: true });
  const fieldsForAgent = agentRoleGrants && scopes.every((s) => !s.includes("."))
    ? entityScope(entity, true)?.fields
    : undefined;
  const agentScope = fieldsForAgent?.some((field) => field.source === "tenant") ? fieldsForAgent : undefined;
  return { entity: name, tenantField, ...(agentScope ? { agentScope } : {}) };
}

/**
 * Validates every entity's permissions and resolves them to permission names
 * ("invoice:delete") by route and by join name, so a role that cannot read
 * Task cannot read it through /projects?join=tasks either. Undefined when no
 * entity has permissions or agent role lists.
 */
export function getPermissionConfig(
  entities: Entity[],
  relationshipMap?: RelationshipMap,
  auth?: AuthConfig
): PermissionConfig | undefined {
  const agentRoutes: PermissionConfig["routes"] = {};
  let hasAgentRules = false;
  for (const entity of entities) {
    const map = mcpMap(entity);
    if (!map) continue;
    for (const op of mcpOperations(entity)) {
      const roles = map[op];
      if (!Array.isArray(roles)) continue;
      if (!hasAgentRules && resolveJwtProviders(auth).length === 0)
        throw Object.assign(new Error(
          `${entity.name}.mcp.${op}: agent role lists need an auth block with a provider that issues JWTs`
        ), { userError: true });
      hasAgentRules = true;
      const route = toRouteName(entity.name);
      agentRoutes[route] ??= {};
      agentRoutes[route][op] = { permission: `agent:${permissionKey(entity.name)}:${op}`, roles };
    }
  }
  if (!hasAgentRules && !hasPermissions(entities)) return undefined;
  const byEntity: Record<string, Partial<Record<PermissionOperation, PermissionRule>>> = {};
  for (const entity of entities) {
    if (!entity.permissions) continue;
    const appendOnly = isAppendOnly(entity) && appendOnlyPermissionError(entity);
    if (appendOnly) throw new Error(appendOnly);
    const rules: Partial<Record<PermissionOperation, PermissionRule>> = {};
    for (const [op, roles] of Object.entries(entity.permissions)) {
      if (!(PERMISSION_OPERATIONS as readonly string[]).includes(op))
        throw new Error(
          `${entity.name}.permissions: unknown operation "${op}"; use ${PERMISSION_OPERATIONS.join(", ")}`
        );
      if (!Array.isArray(roles) || roles.some((r) => typeof r !== "string" || !r))
        throw new Error(`${entity.name}.permissions.${op} must be a list of role names`);
      rules[op as PermissionOperation] = {
        permission: `${permissionKey(entity.name)}:${op}`,
        roles,
      };
    }
    byEntity[entity.name] = rules;
  }

  const routes: PermissionConfig["routes"] = {};
  for (const [name, rules] of Object.entries(byEntity))
    routes[toRouteName(name)] = rules;

  const joins: PermissionConfig["joins"] = {};
  for (const relations of Object.values(relationshipMap ?? {})) {
    for (const relation of relations) {
      const read = byEntity[relation.name]?.read;
      if (!read) continue;
      const name = getRelationshipName(relation);
      for (const key of new Set([name, pluralize(name)])) {
        const list = joins[key] ?? [];
        if (!list.some((rule) => rule.permission === read.permission))
          list.push(read);
        joins[key] = list;
      }
    }
  }
  return { routes, joins, ...(hasAgentRules && { agentRoutes }), grants: resolveGrants(entities, auth, hasAgentRules) };
}

/** A direct scopeBy field and the auth context value that fills it. */
export interface DirectScopeField {
  field: string;
  /** userId and email map to the caller's own; anything else is the tenant. */
  source: "userId" | "email" | "tenant";
}

/**
 * One scopeBy path through parents (task.project.organizationId), resolved to
 * the foreign keys it follows, for services that filter in SQL (Go, Python).
 */
export interface NestedScopeData {
  /** The entity's foreign key to the first parent, as .apsorc names it (taskId). */
  field: string;
  /**
   * Each parent on the way to the tenant, nearest first: the entity, and its
   * foreign key to the next parent (none on the last).
   */
  parents: { entity: string; field?: string }[];
  /** The field on the last parent that holds the tenant. */
  tenantField: string;
  /** userId and email map to the caller's own; anything else is the tenant. */
  source: "userId" | "email" | "tenant";
}

/** What Go and Python services need to scope one entity. */
export interface EntityScopeData {
  fields: DirectScopeField[];
  /** Paths through a parent; empty unless the relationship map was given. */
  nested: NestedScopeData[];
  bypassRoles: string[];
}

const scopeSource = (contextKey: string): "userId" | "email" | "tenant" =>
  contextKey === "userId" || contextKey === "email" ? contextKey : "tenant";

/**
 * The scopeBy paths of an entity that run through parents, each resolved hop
 * by hop. Every step before the last must be a many-to-one relationship: its
 * foreign key is what the SQL filter follows.
 */
export function nestedScopes(
  entity: Entity,
  relationshipMap: RelationshipMap
): NestedScopeData[] {
  if (!entity.scopeBy) return [];
  return parseScopeBy(entity.scopeBy)
    .filter((s) => !s.direct && s.path)
    .map((s) => {
      const steps = s.path!.split(".");
      const tenantField = steps.pop()!;
      let from = entity.name;
      const hops = steps.map((step) => {
        const relation = (relationshipMap[from] ?? []).find(
          (r) => r.type === "ManyToOne" && getRelationshipName(r) === step
        );
        if (!relation)
          throw new Error(
            `${entity.name}.scopeBy "${s.path}": "${step}" must be a many-to-one relationship of ${from}`
          );
        const hop = { entity: relation.name, field: getRelationshipIdField(relation) };
        from = relation.name;
        return hop;
      });
      return {
        field: hops[0].field,
        parents: hops.map((h, i) => ({ entity: h.entity, field: hops[i + 1]?.field })),
        tenantField,
        source: scopeSource(contextKeyOf(tenantField, entity.scopeOptions?.idIs)),
      };
    });
}

/**
 * The direct scopeBy fields of an entity, for services that filter in their
 * own queries (Go, Python). Undefined without auth: with no caller identity
 * there is no tenant to scope by. Paths through a parent (task.workspaceId)
 * are resolved only when the relationship map is given.
 */
export function entityScope(
  entity: Entity,
  hasAuth: boolean,
  relationshipMap?: RelationshipMap
): EntityScopeData | undefined {
  if (!hasAuth || !entity.scopeBy) return undefined;
  const [config] = getScopedEntities([entity]);
  const fields = config.scopes
    .filter((s) => s.direct)
    .map((s) => ({ field: s.field, source: scopeSource(s.contextKey) }));
  const nested = relationshipMap ? nestedScopes(entity, relationshipMap) : [];
  if (fields.length === 0 && nested.length === 0) return undefined;
  return {
    fields,
    nested,
    bypassRoles: config.bypassRoles,
  };
}

/** One entity in the relation table every generated service checks. */
export interface RelationScope {
  /** Set when the entity's reads are tenant-scoped: the roles that skip its scope. */
  bypassRoles?: string[];
  /**
   * Set with bypassRoles: the entity's own scopeBy fields and the caller
   * value each must equal (userId, email, or any other name for the tenant).
   * Rows loaded through a relation are limited by these, so a row that points
   * at another tenant's row does not carry it into a response.
   */
  scope?: Record<string, string>;
  /**
   * Each relation a request can load, by the name requests use: the entity it
   * loads, and whether a caller limited to its tenant on this entity stays in
   * that tenant on the related rows (the target is scoped by the same keys).
   */
  relations: Record<string, [entity: string, sameTenant: boolean]>;
}

/**
 * The relation table for the one rule on loading relations (R7): the tenant
 * filter limits only the entity a request starts from, so a user caller may
 * load a relation onto a tenant-scoped entity only when
 * - the caller holds a role that skips that entity's scope, or
 * - the caller is limited to its tenant on the entity the relation starts
 *   from, and the target is scoped by the same keys (Project.tasks).
 * Any other load is refused, for every query syntax and at every depth. The
 * rows of an allowed same-key relation are still limited to the caller's
 * tenant by the target's own scope fields (`scope`), so the rule does not rely
 * on every stored foreign key pointing inside the tenant. A service caller is
 * not limited. Each language walks this table at run time.
 *
 * Undefined without auth or when no entity is scoped.
 */
export function relationScopes(
  entities: Entity[],
  relationshipMap: RelationshipMap | undefined,
  hasAuth: boolean
): Record<string, RelationScope> | undefined {
  if (!hasAuth) return undefined;
  const scoped = new Map<
    string,
    { keys: Set<string>; bypassRoles: string[]; scope: Record<string, string>; parents: string[] }
  >();
  for (const config of getScopedEntities(entities, relationshipMap)) {
    scoped.set(config.name, {
      keys: new Set(config.scopes.map((s) => s.contextKey)),
      bypassRoles: config.bypassRoles,
      scope: Object.fromEntries(
        config.scopes.filter((s) => s.direct).map((s) => [s.field, s.contextKey])
      ),
      // Entities this one is scoped through (project.organizationId -> Project).
      parents: config.scopes.filter((s) => !s.direct).map((s) => s.parentEntity ?? ""),
    });
  }
  if (scoped.size === 0) return undefined;
  const table: Record<string, RelationScope> = {};
  for (const entity of entities) {
    const from = scoped.get(entity.name);
    const relations: RelationScope["relations"] = {};
    for (const relation of relationshipMap?.[entity.name] ?? []) {
      const name = getRelationshipName(relation);
      const many = relation.type === "OneToMany" || relation.type === "ManyToMany";
      const to = scoped.get(relation.name);
      // A target scoped through a parent has no tenant column to check on the
      // loaded rows. Its rows are the caller's by definition only when loaded
      // from that parent, through the one relation between the two.
      const fromParent =
        !to ||
        to.parents.every(
          (parent) =>
            parent === entity.name &&
            (relationshipMap?.[entity.name] ?? []).filter((r) => r.name === relation.name).length === 1
        );
      relations[many ? pluralize(name) : name] = [
        relation.name,
        Boolean(from && to && fromParent && [...to.keys].every((key) => from.keys.has(key))),
      ];
    }
    table[entity.name] = { bypassRoles: from?.bypassRoles, scope: from?.scope, relations };
  }
  return table;
}

/**
 * One warning per provider that maps no tenant claim while entities are
 * tenant-scoped: its users would get 403 on every one of those entities.
 * Hosted storage tools also need the tenant, so `storageTools` adds one
 * warning per such provider for them.
 */
export function tenantClaimWarnings(
  entities: Entity[],
  auth?: AuthConfig,
  storageTools = false
): string[] {
  const unmapped = resolveJwtProviders(auth).filter(
    (p) => !p.claims.workspaceId && !p.claims.organizationId
  );
  const storageWarnings = storageTools
    ? unmapped.map(
        (p) =>
          `auth provider "${p.provider}" (${p.issuer}) has no tenant claim, but the storage tools need one. Each storage tool call with a token from this provider will get "No tenant in the auth context". Set auth.claims.organizationId to the claim that holds the tenant.`
      )
    : [];
  const scoped = getScopedEntities(entities)
    .filter((e) =>
      e.scopes.some((s) => s.contextKey !== "userId" && s.contextKey !== "email")
    )
    .map((e) => e.name);
  if (scoped.length === 0) return storageWarnings;
  const names =
    scoped.length > 2
      ? `${scoped[0]}, ${scoped[1]} and ${scoped.length - 2} more are`
      : `${scoped.join(" and ")} ${scoped.length === 1 ? "is" : "are"}`;
  return [
    ...unmapped.map(
      (p) =>
        `auth provider "${p.provider}" (${p.issuer}) has no tenant claim, but ${names} tenant-scoped. Tokens from this provider will get 403 "No tenant in the auth context" on ${scoped.length === 1 ? "that entity" : "those entities"}. Set auth.claims.organizationId to the claim that holds the tenant.`
    ),
    ...storageWarnings,
  ];
}

/**
 * The foreign keys of an entity that point at a tenant-scoped entity, as
 * field -> that entity, from [field, entity] pairs in the generator's own
 * naming. On a write a user caller may only name rows it could read there
 * (R8). The entity's own scopeBy fields are left out: a write sets those from
 * the caller.
 */
export function scopedReferences(
  entity: Entity,
  foreignKeys: [field: string, target: string][],
  scopes: Record<string, RelationScope> | undefined
): Record<string, string> {
  const own = new Set(entity.scopeBy ? [entity.scopeBy].flat() : []);
  return Object.fromEntries(
    foreignKeys.filter(
      ([field, target]) => !own.has(field) && scopes?.[target]?.bypassRoles !== undefined
    )
  );
}

/*
 * Access text for the OpenAPI contract (/_docs-json). An app builder reading
 * the contract should leave these rules to the API instead of copying them
 * into the browser: matching users to roles by email, sending the tenant on a
 * write, hiding a delete button as the only check.
 */

const PROVIDER_NAMES: Record<string, string> = {
  "better-auth": "Better Auth",
  auth0: "Auth0",
  clerk: "Clerk",
  cognito: "Amazon Cognito",
  jwt: "a JWT issuer",
};

const KEY_ONLY_DESCRIPTION =
  "Every request needs the service API key in the `x-api-key` header; without it the API answers 401. " +
  "The key is for server-side callers only. Never put it in a browser app: a browser app calls its own backend, which calls this API.";

/** "the token's `o.rol` claim", naming each provider's claim when they differ. */
function claimText(providers: ResolvedJwtAuth[], pick: (p: ResolvedJwtAuth) => string | undefined): string | undefined {
  const names = [...new Set(providers.map((p) => pick(p)).filter((n): n is string => Boolean(n)))];
  if (names.length === 0) return undefined;
  return `the token's ${names.map((n) => `\`${n}\``).join(" or ")} claim`;
}

const tenantClaim = (p: ResolvedJwtAuth) => p.claims.workspaceId ?? p.claims.organizationId;

const joinWords = (words: string[], last = "and"): string =>
  words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} ${last} ${words[words.length - 1]}`;

/**
 * One operation's role rule as a sentence, for its OpenAPI description:
 * "Requires role: manager (from the token's `o.rol` claim). Other callers get 403."
 */
export function roleRuleText(rule: PermissionRule, auth?: AuthConfig): string {
  const providers = resolveJwtProviders(auth);
  const roles = claimText(providers, (p) => p.claims.roles);
  const perms = claimText(providers, (p) => p.claims.permissions);
  return (
    `Requires role: ${joinWords(rule.roles, "or")}${roles ? ` (from ${roles})` : " (from the token)"}` +
    `${perms ? `, or \`${rule.permission}\` in ${perms}` : ""}. Other signed-in users get 403. ` +
    "The API checks this; a client app must not re-implement it."
  );
}

/** Each guarded operation of an entity and its rule, from .apsorc permissions. */
export function entityRoleRules(entity: Entity): Partial<Record<PermissionOperation, PermissionRule>> {
  return Object.fromEntries(
    Object.entries(entity.permissions ?? {}).map(([op, roles]) => [
      op,
      { permission: `${permissionKey(entity.name)}:${op}`, roles: roles ?? [] },
    ])
  );
}

/**
 * The OpenAPI info.description: who signs callers in, how records are scoped
 * and which operations need which role, in plain words.
 */
export function accessSummary(entities: Entity[], auth?: AuthConfig): string {
  const providers = resolveJwtProviders(auth);
  if (providers.length === 0) return KEY_ONLY_DESCRIPTION;
  const lines: string[] = [
    "**Access rules.** This API enforces every rule below on every request. A client app must not re-implement them: " +
      "do not look users up to decide their role, do not send the tenant field, and do not treat a hidden button as the check.",
    "",
    `- **Sign-in:** ${joinWords(
      [...new Set(providers.map((p) => (p.provider === "jwt" ? `a JWT issuer (${p.issuer})` : PROVIDER_NAMES[p.provider])))],
      "or"
    )}. Send the signed-in user's token as \`Authorization: Bearer <token>\`. Without a valid token the API answers 401.`,
  ];

  const tenant = claimText(providers, tenantClaim) ?? "the token's tenant claim";
  const user = claimText(providers, (p) => p.claims.userId) ?? "the token's `sub` claim";
  // Entities by scope sentence, so a schema scoped by one field reads as one line.
  const byScope = new Map<string, { names: string[]; fields: string[] }>();
  for (const { name, scopes, bypassRoles } of getScopedEntities(entities)) {
    const parts = scopes.map((s) =>
      s.direct
        ? `\`${s.field}\` is taken from ${s.contextKey === "userId" ? user : s.contextKey === "email" ? "the token's email claim" : tenant}`
        : `rows are limited through \`${s.path}\` to the caller's tenant (${tenant})`
    );
    const bypass = bypassRoles.length > 0 ? ` Callers with role ${joinWords(bypassRoles, "or")} see every tenant.` : "";
    const key = `${parts.join("; ")}.${bypass}`;
    const group = byScope.get(key) ?? { names: [], fields: scopes.filter((s) => s.direct).map((s) => `\`${s.field}\``) };
    group.names.push(name);
    byScope.set(key, group);
  }
  for (const [scope, { names, fields }] of byScope) {
    const it = fields.length > 1 ? "them" : "it";
    lines.push(
      `- **Scoped records:** ${joinWords(names)}: ${scope} Reads and lists return only the caller's records` +
        (fields.length > 0
          ? `, and creates and updates set ${joinWords(fields)} from the token. The client must not send ${it} or filter by ${it}.`
          : ".")
    );
  }

  const guarded = entities.filter((e) => e.permissions && Object.keys(e.permissions).length > 0);
  if (guarded.length > 0) {
    const roles = claimText(providers, (p) => p.claims.roles) ?? "the token";
    const perms = claimText(providers, (p) => p.claims.permissions);
    lines.push(
      `- **Roles** come from ${roles}${perms ? ` (a permission such as \`${permissionKey(guarded[0].name)}:delete\` in ${perms} also passes)` : ""}. ` +
        "A caller without the role gets 403. Operations not listed are open to any signed-in user:"
    );
    for (const entity of guarded) {
      // Operations that need the same roles share a clause.
      const byRoles = new Map<string, string[]>();
      for (const op of PERMISSION_OPERATIONS) {
        const roles = entity.permissions?.[op];
        if (!roles) continue;
        const key = joinWords(roles, "or");
        byRoles.set(key, [...(byRoles.get(key) ?? []), op]);
      }
      const clauses = [...byRoles].map(([roles, ops]) => `${joinWords(ops)} need${ops.length === 1 ? "s" : ""} ${roles}`);
      lines.push(`  - ${entity.name}: ${clauses.join("; ")}.`);
    }
    lines.push(
      "- To show only the actions a user may take, read the role from the same token, and still handle 403."
    );
  }

  lines.push(
    "- **API key:** server-side callers may send the service key in `x-api-key` instead of a token. It is not limited to one tenant or role. Never put it in a browser app."
  );
  return lines.join("\n");
}
