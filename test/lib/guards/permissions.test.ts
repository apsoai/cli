import { expect, describe, test } from "@jest/globals";
import * as ts from "typescript";
import { DataSource, EntitySchema, In, IsNull } from "typeorm";
import { PGliteDriver } from "typeorm-pglite";
import { getPermissionConfig } from "../../../src/lib/guards";
import { GoGenerator } from "../../../src/lib/generators/go";
import { PythonGenerator } from "../../../src/lib/generators/python";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";
import { AuthConfig, Entity, GeneratorConfig, RelationshipMap, TargetLanguage } from "../../../src/lib/types";
import { loadRestRequest, restGuardSources } from "../../helpers/rest-guard";

const entities: Entity[] = [
  { name: "Organization", fields: [{ name: "name", type: "text" }] },
  {
    name: "Project",
    scopeBy: "organizationId",
    permissions: { delete: ["admin"] },
    fields: [{ name: "title", type: "text" }],
  },
  {
    name: "Invoice",
    permissions: { read: ["admin", "billing"], create: [] },
    fields: [{ name: "total", type: "integer" }],
  },
];
const relationshipMap: RelationshipMap = {
  Organization: [{ name: "Invoice", type: "OneToMany" }],
  Invoice: [{ name: "Organization", type: "ManyToOne" }],
};
const jwt: AuthConfig = { provider: "jwt", jwt: { issuer: "https://issuer.example.com/", audience: "api" } };

// Each constructor points Eta at its language's templates, so build at the point of use.
const generator = (language: TargetLanguage) => {
  const config: GeneratorConfig = { rootFolder: "/tmp/perm-test", entities, relationshipMap, apiType: "rest", language };
  if (language === "go") return new GoGenerator(config);
  if (language === "python") return new PythonGenerator(config);
  return new TypeScriptGenerator(config);
};

const bad = (permissions: unknown) =>
  getPermissionConfig([{ name: "Project", permissions: permissions as any }]);

describe("getPermissionConfig", () => {
  test("is undefined when no entity has permissions", () => {
    expect(getPermissionConfig([{ name: "Project" }])).toBeUndefined();
  });

  test("names each guarded operation and maps joins to the target's read rule", () => {
    const config = getPermissionConfig(entities, relationshipMap)!;
    expect(config.routes).toEqual({
      projects: { delete: { permission: "project:delete", roles: ["admin"] } },
      invoices: {
        read: { permission: "invoice:read", roles: ["admin", "billing"] },
        create: { permission: "invoice:create", roles: [] },
      },
    });
    // /organizations?join=invoices must not leak invoices to a member.
    const read = { permission: "invoice:read", roles: ["admin", "billing"] };
    expect(config.joins).toEqual({ invoice: [read], invoices: [read] });
    expect(config.grants).toBeUndefined();
  });

  test("rejects an unknown operation and a non-list", () => {
    expect(() => bad({ write: ["admin"] })).toThrow('unknown operation "write"');
    expect(() => bad({ delete: "admin" })).toThrow("must be a list of role names");
    expect(() => bad({ delete: [""] })).toThrow("must be a list of role names");
  });
});

const grantsEntity = (extra: Partial<Entity> = {}): Entity => ({
  name: "RolePermission",
  scopeBy: "organizationId",
  permissions: { create: ["owner"], update: ["owner"], delete: ["owner"] },
  fields: [
    { name: "role", type: "text" },
    { name: "permission", type: "text" },
  ],
  ...extra,
});

describe("grants entity", () => {
  test("is used when declared, with its tenant field", () => {
    const config = getPermissionConfig([...entities, grantsEntity()], relationshipMap)!;
    expect(config.grants).toEqual({ entity: "RolePermission", tenantField: "organizationId" });
  });

  test("must guard its own writes, or anyone could grant themselves anything", () => {
    const open = grantsEntity({ permissions: { create: ["owner"] } });
    expect(() => getPermissionConfig([...entities, open])).toThrow("any signed-in user can grant themselves");
  });

  test("must be tenant-scoped when the schema is", () => {
    const global = grantsEntity({ scopeBy: undefined });
    expect(() => getPermissionConfig([...entities, global])).toThrow("would apply in every tenant");
  });

  test("needs role and permission fields, and a named entity must exist", () => {
    expect(() => getPermissionConfig([...entities, grantsEntity({ fields: [{ name: "role", type: "text" }] })])).toThrow(
      '"permission" text field'
    );
    expect(() => getPermissionConfig(entities, {}, { provider: "better-auth", url: "https://app.example.com/api/auth", permissionEntity: "Grant" })).toThrow(
      'auth.permissionEntity "Grant" is not an entity'
    );
  });
});

describe("TypeScript permission guard", () => {
  test("renders the role table and registers it between the key check and scope", async () => {
    const files = await generator("typescript").generateGuards(entities, jwt, relationshipMap);
    const guard = files.find((f) => f.path === "guards/permission.guard.ts")!.content;
    expect(guard).toContain('"permission": "invoice:create"');
    expect(guard).toContain("Missing permission");
    expect(guard).not.toContain("DataSource");

    const withGrants = await generator("typescript").generateGuards([...entities, grantsEntity()], jwt, relationshipMap);
    const grantGuard = withGrants.find((f) => f.path === "guards/permission.guard.ts")!.content;
    expect(grantGuard).toContain(".getRepository('RolePermission')");
    expect(grantGuard).toContain("organizationId: IsNull()");

    const mod = files.find((f) => f.path === "guards/guards.module.ts")!.content;
    const order = ["useExisting: ApiKeyGuard", "useClass: PermissionGuard", "useClass: ScopeGuard"].map((s) => mod.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("a hand-written route can name its own permission", async () => {
    const files = await generator("typescript").generateGuards(entities, jwt, relationshipMap);
    const guard = files.find((f) => f.path === "guards/permission.guard.ts")!.content;
    expect(guard).toContain("export const Permission = (permission: string, ...roles: string[])");
    // The declared rule wins; the path and method rule is the fallback.
    expect(guard).toMatch(/getAllAndOverride<Rule>\(PERMISSION_KEY[^?]+\?\? \(entity && operation/);
    expect(files.find((f) => f.path === "guards/index.ts")!.content).toContain("Permission }");
  });

  test("no permissions, no guard", async () => {
    const plain = entities.map((e) => ({ ...e, permissions: undefined }));
    const files = await generator("typescript").generateGuards(plain, jwt, relationshipMap);
    expect(files.some((f) => f.path === "guards/permission.guard.ts")).toBe(false);
    expect(files.find((f) => f.path === "guards/guards.module.ts")!.content).not.toContain("PermissionGuard");
  });

  test("permissions without auth is an error, not an open API", async () => {
    await expect(generator("typescript").generateGuards(entities, undefined, relationshipMap)).rejects.toThrow(
      "permissions in .apsorc need an auth block"
    );
  });
});

describe.each(["python", "go"] as const)("%s", (language) => {
  const file = language === "python" ? "permissions.py" : "middleware/permission.go";
  const grants: Entity = {
    name: "RolePermission",
    scopeBy: "organizationId",
    permissions: { create: ["admin"], update: ["admin"], delete: ["admin"] },
    fields: [{ name: "role", type: "text" }, { name: "permission", type: "text" }],
  };

  test("generates the permission check with the same names as TypeScript", async () => {
    const files = await generator(language).generateGuards(entities, jwt, relationshipMap);
    const content = files.find((f) => f.path === file)!.content;
    for (const name of ["project:delete", "invoice:read", "invoice:create"]) expect(content).toContain(name);
    // The join rule is keyed by relation name, singular and plural.
    expect(content).toMatch(/"invoices": [[{]/);
    // No grants entity in this schema: no table is read.
    expect(content).not.toContain("RolePermission");
    const auth = files.find((f) => f.path.endsWith(language === "python" ? "auth.py" : "auth.go"))!.content;
    expect(auth).toMatch(language === "python" ? /permissions=_roles\(/ : /Permissions:\s+roles\(/);
  });

  test("reads grants for the caller's tenant, or for every tenant when it is null", async () => {
    const files = await generator(language).generateGuards([...entities, grants], jwt, relationshipMap);
    const content = files.find((f) => f.path === file)!.content;
    expect(content).toContain(language === "python" ? "RolePermission.organizationId" : `"organizationId" IS NULL OR`);
  });

  test("the index wires the check in after authentication", async () => {
    const [index] = await generator(language).generateIndexModule(entities, "rest", { auth: jwt });
    expect(index.content).toContain(language === "python" ? "Depends(require_permission)" : "middleware.PermissionMiddleware(db, r.BasePath())");
    const plain = entities.map((e) => ({ ...e, permissions: undefined }));
    const [none] = await generator(language).generateIndexModule(plain, "rest", { auth: jwt });
    expect(none.content).not.toMatch(/require_permission|PermissionMiddleware/);
  });

  test("no permissions, no file", async () => {
    const plain = entities.map((e) => ({ ...e, permissions: undefined }));
    const files = await generator(language).generateGuards(plain, jwt, relationshipMap);
    expect(files.some((f) => f.path === file)).toBe(false);
  });

  test("refuses the same unsafe schemas as TypeScript", async () => {
    await expect(generator(language).generateGuards(entities, undefined, relationshipMap)).rejects.toThrow(
      "permissions in .apsorc need an auth block"
    );
    const open = { ...grants, permissions: { create: ["admin"] } };
    await expect(generator(language).generateGuards([...entities, open], jwt, relationshipMap)).rejects.toThrow(
      "must list roles for create, update and delete"
    );
    const unscoped = { ...grants, scopeBy: undefined };
    await expect(generator(language).generateGuards([...entities, unscoped], jwt, relationshipMap)).rejects.toThrow(
      "needs a direct scopeBy field"
    );
  });
});

// ---------- apsoai/cli#285: an agent reaches only the routes marked as MCP tools ----------

type Meta = Record<string, unknown>;
type Handler = (() => null) & { meta: Meta };
const handlerWith = (meta: Meta = {}): Handler => Object.assign(() => null, { meta });
const metaOf = (target: Handler | undefined, key: string) => target?.meta?.[key];
// Stand-in for Nest's Reflector: route metadata lives on the handler's `meta`.
const reflector = {
  get: (key: string, target: Handler) => metaOf(target, key),
  getAllAndOverride: (key: string, targets: Handler[]) => targets.map((t) => metaOf(t, key)).find((v) => v !== undefined),
};
class ForbiddenException extends Error {}
const noDecoration = () => null;
const nestStubs: Record<string, unknown> = {
  "@nestjs/common": { Injectable: () => noDecoration, SetMetadata: (key: string, value: unknown) => ({ key, value }), ForbiddenException },
  typeorm: { In, IsNull },
  "@nestjs/core": { Reflector: class {} },
  "./auth.guard": { IS_PUBLIC_KEY: "isPublic" },
  "@apso/mcp": { MCP_EXTENSION: "x-apso-mcp" },
};
type GuardCall = ((method: string, path: string, request: Record<string, any>, meta?: Meta) => Promise<boolean | string>) & {
  last?: Record<string, any>;
};
const TOOL: Meta = { "swagger/apiExtension": { "x-apso-mcp": {} } };

/**
 * Run a rendered permission.guard.ts with stand-ins for Nest.
 * @param {object} source - The rendered guard and request adapter
 * @param {DataSource} dataSource - The database for role grants
 * @returns {Function} A call that answers true, or the refusal's message, and leaves the request in `last`
 */
function loadGuard(source: ReturnType<typeof restGuardSources>, dataSource?: DataSource) {
  const js = ts.transpileModule(source.guard, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true },
  }).outputText;
  const mod = { exports: {} as any };
  const modules: Record<string, unknown> = { ...nestStubs, "./request": loadRestRequest(source.request) };
  // eslint-disable-next-line no-new-func
  new Function("require", "exports", "module", js)((name: string) => modules[name], mod.exports, mod);
  const guard = new mod.exports.PermissionGuard(reflector, dataSource);
  // `last` is the request of the latest call.
  const call: GuardCall = async (method, path, request, meta = {}) => {
    const req: Record<string, any> = { method, path, route: { path }, ...request };
    call.last = req;
    const ctx = { getHandler: () => handlerWith(meta), getClass: () => handlerWith(), switchToHttp: () => ({ getRequest: () => req }) };
    try {
      return await guard.canActivate(ctx);
    } catch (error) {
      return (error as Error).message;
    }
  };
  return call;
}

const agentEntities: Entity[] = [
  { name: "Project", mcp: ["read"], fields: [{ name: "title", type: "text" }] },
  { name: "Note", fields: [{ name: "body", type: "text" }] },
  { name: "Invoice", mcp: true, permissions: { read: ["owner"] }, fields: [{ name: "total", type: "integer" }] },
];
const noPermissions = agentEntities.map((e) => ({ ...e, permissions: undefined }));
const fileOf = async (list: Entity[], file: string) => {
  const files = await generator("typescript").generateGuards(list, jwt, {});
  return files.find((f) => f.path === file)?.content;
};
const guardOf = async (list: Entity[]) => {
  const files = await generator("typescript").generateGuards(list, jwt, {});
  return restGuardSources(files, "permission.guard");
};
const agent = (roles: string[] = []) => ({ auth: { userId: "u1", workspaceId: "1", roles, mcp: true } });
const user = (roles: string[] = []) => ({ auth: { userId: "u1", workspaceId: "1", roles } });
const NOT_A_TOOL = "This route is not an MCP tool";

describe("TypeScript agent limit (apsoai/cli#285)", () => {
  test("[285.1] a token issued for the MCP address reaches an operation opted in as a tool", async () => {
    const auth = (await fileOf(noPermissions, "guards/auth.guard.ts")) ?? "";
    // The auth guard marks a token whose aud names MCP_RESOURCE_URL.
    expect(auth).toContain("mcp?: boolean;");
    expect(auth).toContain("mcp: (Array.isArray(payload.aud) ? payload.aud : [payload.aud]).some((aud) => isMcpAudience(aud, provider.audience))");
    const run = loadGuard(await guardOf(noPermissions));
    expect(await run("GET", "/Projects", agent(), TOOL)).toBe(true);
  });

  test("[285.11] a token for the derived MCP address is an agent's with MCP_RESOURCE_URL unset", async () => {
    const auth = (await fileOf(noPermissions, "guards/auth.guard.ts")) ?? "";
    const start = auth.indexOf("function isMcpAudience");
    const fn = auth.slice(start, auth.indexOf("\n}\n", start) + 2);
    const js = ts.transpileModule(fn, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
    const isMcpAudience = (resource: string) =>
      // eslint-disable-next-line no-new-func
      new Function("MCP_RESOURCE", `${js}; return isMcpAudience;`)(resource) as (aud: unknown) => boolean;
    // Unset: @apso/mcp derives https://<host>/mcp, so the host is not known here.
    expect(isMcpAudience("")("https://api.example.com/mcp")).toBe(true);
    expect(isMcpAudience("")("https://api.example.com/mcp/")).toBe(true);
    expect(isMcpAudience("")("https://api.example.com")).toBe(false);
    expect(isMcpAudience("")("https://api.example.com/mcp/internal")).toBe(false);
    expect(isMcpAudience("")("not a url")).toBe(false);
    expect(isMcpAudience("")(42)).toBe(false);
    expect(isMcpAudience("https://api.example.com/mcp")("https://api.example.com/mcp")).toBe(true);
    // Set: only that address counts, so a service audience ending in /mcp stays a user's token (R31).
    expect(isMcpAudience("https://tools.example.com/mcp")("https://api.example.com/mcp")).toBe(false);
  });

  test("[285.12] a configured ordinary MCP suffix audience stays ordinary", async () => {
    const source = (await fileOf(noPermissions, "guards/auth.guard.ts")) ?? "";
    const start = source.indexOf("function isMcpAudience");
    const fn = source.slice(start, source.indexOf("\n}\n", start) + 2);
    const js = ts.transpileModule(fn, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
    // eslint-disable-next-line no-new-func
    const classify = new Function("MCP_RESOURCE", `${js}; return isMcpAudience;`)("");
    expect(classify("https://identity.example.com/mcp", "https://identity.example.com/mcp")).toBe(false);
    expect(classify("https://api.example.com/mcp", "https://identity.example.com/mcp")).toBe(true);
    // eslint-disable-next-line no-new-func
    const explicit = new Function("MCP_RESOURCE", `${js}; return isMcpAudience;`)("https://api.example.com/mcp");
    expect(["ordinary", "https://api.example.com/mcp"].some((aud) => explicit(aud, "ordinary"))).toBe(true);
  });

  test("[285.13] a user dispatch cannot reach an unmarked operation", async () => {
    const run = loadGuard(await guardOf(noPermissions));
    expect(await run("GET", "/Notes", { ...user(), apso: { mcp: true } })).toBe(NOT_A_TOOL);
  });

  test("[285.14] a service dispatch retains access to an unmarked operation", async () => {
    const run = loadGuard(await guardOf(noPermissions));
    expect(await run("GET", "/Notes", { auth: { serviceId: "key_1" }, apso: { mcp: true } })).toBe(true);
  });

  test("[285.2] an agent token on an auth entity route gets the MCP-tool refusal from the key guard", async () => {
    const betterAuth: AuthConfig = { provider: "better-auth", url: "https://app.example.com/api/auth" };
    const list: Entity[] = [{ name: "User", fields: [{ name: "email", type: "text" }] }, ...agentEntities];
    const files = await generator("typescript").generateGuards(list, betterAuth, {});
    const key = files.find((f) => f.path === "guards/key.guard.ts")!.content;
    const agentAt = key.indexOf("if (request.auth?.mcp === true)");
    expect(agentAt).toBeGreaterThan(-1);
    expect(key.indexOf(`throw new ForbiddenException('${NOT_A_TOOL}')`, agentAt)).toBeGreaterThan(agentAt);
    expect(key.indexOf("This route is for service callers only")).toBeGreaterThan(agentAt);
  });

  test("[285.2] a token issued for the MCP address is refused on a route that is not a tool", async () => {
    const source = await guardOf(noPermissions);
    // Both ways a request is an agent's: a tool dispatch by @apso/mcp, or its token's audience.
    expect(source.guard).toContain("const agent = Boolean(request.apso?.mcp) || request.auth?.mcp === true;");
    expect(source.guard).toContain("this.reflector.get<Record<string, unknown>>('swagger/apiExtension', context.getHandler())?.[MCP_EXTENSION] !== undefined");
    const run = loadGuard(source);
    expect(await run("GET", "/Notes", agent())).toBe(NOT_A_TOOL);
    expect(run.last?.apso).toEqual({ denied: "not an mcp tool" });
    // A request @apso/mcp dispatched for a tool is an agent's whatever its token.
    expect(await run("GET", "/Notes", { ...user(), apso: { mcp: { clientId: "c" } } })).toBe(NOT_A_TOOL);
    // Without MCP sign-in the guard has no agent rule.
    const plain = await generator("typescript").generateGuards(entities, jwt, relationshipMap);
    const guard = plain.find((f) => f.path === "guards/permission.guard.ts")!.content;
    expect(guard).not.toContain("swagger/apiExtension");
    expect(guard).not.toContain(NOT_A_TOOL);
  });

  test("[285.3] an agent reaches a hand-written route marked as a tool", async () => {
    const run = loadGuard(await guardOf(agentEntities));
    const approve = { ...TOOL, apsoPermission: { permission: "invoice:approve", roles: ["owner"] } };
    expect(await run("POST", "/Invoices/:id/approve", agent(["owner"]), approve)).toBe(true);
    expect(await run("POST", "/Invoices/:id/approve", agent(["member"]), approve)).toBe("Missing permission invoice:approve");
  });

  test("[285.4] an agent on an opted-in operation still needs the permission", async () => {
    const run = loadGuard(await guardOf(agentEntities));
    expect(await run("GET", "/Invoices", agent(["member"]), TOOL)).toBe("Missing permission invoice:read");
    expect(await run("GET", "/Invoices", agent(["owner"]), TOOL)).toBe(true);
  });

  test("[285.5] a token issued for the service's own audience reaches a route that is not a tool", async () => {
    const run = loadGuard(await guardOf(agentEntities));
    expect(await run("GET", "/Notes", user())).toBe(true);
  });

  test("[285.6] an API key caller is a service caller and never an agent", async () => {
    const source = await guardOf(agentEntities);
    expect(source.guard.indexOf("request.auth?.serviceId")).toBeGreaterThan(-1);
    expect(source.guard.indexOf("request.auth?.serviceId")).toBeLessThan(source.guard.indexOf("const agent ="));
    const run = loadGuard(source);
    expect(await run("GET", "/Notes", { auth: { serviceId: "key_1", roles: [] } })).toBe(true);
  });

  test("[285.7] the permission guard is generated for MCP sign-in with no declared permissions", async () => {
    const files = await generator("typescript").generateGuards(noPermissions, jwt, {});
    const guard = files.find((f) => f.path === "guards/permission.guard.ts")?.content;
    expect(guard).toBeDefined();
    expect(guard).toMatch(/ENTITY_PERMISSIONS: Record<[^=]+= {};/);
    expect(guard).not.toContain("DataSource");
    const mod = files.find((f) => f.path === "guards/guards.module.ts")!.content;
    expect(mod.indexOf("useExisting: ApiKeyGuard")).toBeGreaterThan(-1);
    expect(mod.indexOf("useClass: PermissionGuard")).toBeGreaterThan(mod.indexOf("useExisting: ApiKeyGuard"));
    expect(files.find((f) => f.path === "guards/index.ts")!.content).toContain("PermissionGuard");
    const interceptor = files.find((f) => f.path === "guards/relations.interceptor.ts");
    expect(interceptor?.content ?? "").not.toContain("PermissionGuard");
  });

  test("[285.8] an agent is refused on an operation the entity does not opt in", async () => {
    const run = loadGuard(await guardOf(agentEntities));
    expect(await run("POST", "/Projects", agent())).toBe(NOT_A_TOOL);
  });

  test("[285.9] an agent is refused on a handler of an opted-in operation that carries no tool mark", async () => {
    // Invoice opts in update, but PUT (replace) and POST /bulk carry no @McpTool.
    const run = loadGuard(await guardOf(agentEntities));
    expect(await run("PUT", "/Invoices/:id", agent(["owner"]))).toBe(NOT_A_TOOL);
    expect(await run("POST", "/Invoices/bulk", agent(["owner"]))).toBe(NOT_A_TOOL);
  });

  test("[285.10] the gateway's service token is a service caller and never an agent", async () => {
    // ApiKeyGuard sets serviceId for a verified gateway token, as for a key.
    const run = loadGuard(await guardOf(agentEntities));
    expect(await run("GET", "/Notes", { auth: { serviceId: "key_1", roles: [], mcp: false } })).toBe(true);
  });
});

describe("R33 agent role lists", () => {
  const invoice: Entity = {
    name: "Invoice",
    permissions: { delete: ["admin", "owner"] },
    mcp: { read: true, delete: ["owner"] },
  };
  const path = "/Invoices/:id";

  test("the agent limit is additional to the user's permission", async () => {
    const run = loadGuard(await guardOf([invoice]));
    expect(await run("DELETE", path, agent(["admin", "owner"]), TOOL)).toBe(true);
    expect(await run("DELETE", path, agent(["admin"]), TOOL)).toBe("Forbidden");
    expect(await run("DELETE", path, { ...user(["admin"]), apso: { mcp: true } }, TOOL)).toBe("Forbidden");
    expect(await run("DELETE", path, user(["admin"]), TOOL)).toBe(true);
    expect(await run("DELETE", path, { auth: { serviceId: "key" }, apso: { mcp: true } }, TOOL)).toBe(true);
    expect(await run("DELETE", path, agent(["member"]), TOOL)).toBe("Missing permission invoice:delete");
    expect(await run("GET", path, agent(), TOOL)).toBe(true);
  });

  test("an empty list applies without ordinary permission rules", async () => {
    const run = loadGuard(await guardOf([{ name: "Invoice", mcp: { read: [] } }]));
    expect(await run("GET", path, agent(["owner"]), TOOL)).toBe("Forbidden");
    expect(await run("GET", path, user(), TOOL)).toBe(true);
  });

  test("an unscoped grant table cannot extend an agent role list", async () => {
    const run = loadGuard(await guardOf([invoice, grantsEntity({ scopeBy: undefined })]));
    expect(await run("DELETE", path, agent(["admin"]), TOOL)).toBe("Forbidden");
  });

  test("only a matching role grant in the caller's tenant extends defaults", async () => {
    const grants = new EntitySchema<{ id: number; organizationId: number | null; userId: string | null; role: string; permission: string }>({
      name: "RolePermission",
      columns: {
        id: { type: Number, primary: true, generated: true },
        organizationId: { type: Number, nullable: true },
        userId: { type: String, nullable: true },
        role: { type: String },
        permission: { type: String },
      },
    });
    const db = new DataSource({ type: "postgres", driver: new PGliteDriver().driver, entities: [grants], synchronize: true });
    await db.initialize();
    try {
      const repo = db.getRepository(grants);
      const grant = { role: "admin", permission: "agent:invoice:delete", userId: "u1" };
      await repo.insert([
        { ...grant, organizationId: 1 },
        { ...grant, organizationId: null },
        { ...grant, organizationId: 2, role: "owner" },
        { ...grant, organizationId: 2, permission: "agent:invoice:read" },
        { ...grant, organizationId: 1, role: "member" },
      ]);
      const run = loadGuard(await guardOf([invoice, grantsEntity()]), db);
      expect(await run("DELETE", path, agent(["owner"]), TOOL)).toBe(true);
      expect(await run("DELETE", path, agent(["member"]), TOOL)).toBe("Missing permission invoice:delete");
      const caller = agent(["staff", "admin"]);
      expect(await run("DELETE", path, caller, TOOL)).toBe(true);
      const scopedGrant = grantsEntity({ scopeBy: ["userId", "organizationId"] });
      const runWithUserScope = loadGuard(await guardOf([invoice, scopedGrant]), db);
      expect(await runWithUserScope("DELETE", path, caller, TOOL)).toBe(true);
      expect(await runWithUserScope("DELETE", path, { auth: { ...caller.auth, userId: "u2" } }, TOOL)).toBe("Forbidden");
      const refused = await Promise.all(["2", undefined].map((workspaceId) => {
        const auth = { ...caller.auth, workspaceId, permissions: [grant.permission] };
        return run("DELETE", path, { auth }, TOOL);
      }));
      expect(refused).toEqual(["Forbidden", "Forbidden"]);
    } finally {
      await db.destroy();
    }
  });
});
