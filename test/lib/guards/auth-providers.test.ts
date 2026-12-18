/* eslint-disable no-await-in-loop -- each language is checked in turn */
import { expect, describe, test } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GoGenerator } from "../../../src/lib/generators/go";
import { PythonGenerator } from "../../../src/lib/generators/python";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";
import {
  AuthConfig,
  Entity,
  GeneratorConfig,
  TargetLanguage,
  assertSignInProvider,
  authProviders,
  resolveJwtAuth,
} from "../../../src/lib/types";
import { tenantClaimWarnings } from "../../../src/lib/guards";
import { parseRelationships } from "../../../src/lib/utils/relationships";
import { addMissingPythonDep } from "../../../src/lib/utils/crud-deps";
import { ensureDevKey } from "../../../src/lib/utils/template";

const entities: Entity[] = [
  { name: "Organization", fields: [{ name: "name", type: "text" }] },
  { name: "Member", fields: [{ name: "name", type: "text" }] },
  {
    name: "Project",
    scopeBy: "organizationId",
    fields: [{ name: "title", type: "text" }],
  },
];

const config = (language: TargetLanguage): GeneratorConfig => ({
  rootFolder: "/tmp/auth-test",
  entities,
  relationshipMap: {},
  apiType: "rest",
  language,
});
// Each constructor points Eta at its language's templates (global state), so
// build the generator at the point of use.
const generators = {
  get typescript() {
    return new TypeScriptGenerator(config("typescript"));
  },
  get go() {
    return new GoGenerator(config("go"));
  },
  get python() {
    return new PythonGenerator(config("python"));
  },
};

const jwt = (provider: "auth0" | "clerk" | "cognito" | "jwt"): AuthConfig => ({
  provider,
  jwt: { issuer: "https://issuer.example.com/", audience: "api" },
});

/** The file holding the API key check (TypeScript keeps it apart from user sign-in). */
const keyFile = async (language: TargetLanguage, auth?: AuthConfig) => {
  const files = await generators[language].generateGuards(entities, auth);
  const name = { typescript: "guards/key.guard.ts", go: "middleware/auth.go", python: "auth.py" }[language];
  return files.find((f) => f.path === name)?.content ?? "";
};

const guardFile = async (language: TargetLanguage, auth: AuthConfig) => {
  const files = await generators[language].generateGuards(entities, auth);
  const name = { typescript: "guards/auth.guard.ts", go: "middleware/auth.go", python: "auth.py" }[language];
  return files.find((f) => f.path === name)?.content ?? "";
};

describe("resolveJwtAuth", () => {
  test("defaults the JWKS URL from the issuer and RS256", () => {
    const r = resolveJwtAuth({ provider: "jwt", jwt: { issuer: "https://a.example.com/" } });
    expect(r.jwksUri).toBe("https://a.example.com/.well-known/jwks.json");
    expect(r.algorithms).toEqual(["RS256"]);
    expect(r.audience).toBeUndefined();
  });

  test("fills each provider's claim names, and .apsorc claims override them", () => {
    expect(resolveJwtAuth({ provider: "clerk", jwt: { issuer: "https://c" } }).claims).toMatchObject({ workspaceId: "o.id", roles: "o.rol" });
    expect(resolveJwtAuth({ provider: "cognito", jwt: { issuer: "https://c" } }).claims.roles).toBe("cognito:groups");
    expect(
      resolveJwtAuth({ provider: "auth0", jwt: { issuer: "https://c" }, claims: { workspaceId: "https://x/org" } }).claims
    ).toMatchObject({ userId: "sub", workspaceId: "https://x/org" });
  });

  test("accepts EdDSA (Better Auth's JWT plugin) and keeps authorized parties", () => {
    const r = resolveJwtAuth({ provider: "jwt", jwt: { issuer: "https://c", algorithms: ["EdDSA"], authorizedParties: ["https://app"] } });
    expect(r.algorithms).toEqual(["EdDSA"]);
    expect(r.authorizedParties).toEqual(["https://app"]);
  });

  test("rejects a missing issuer and symmetric algorithms", () => {
    expect(() => resolveJwtAuth({ provider: "jwt", jwt: { issuer: "" } })).toThrow(/issuer is required/);
    expect(() => resolveJwtAuth({ provider: "jwt", jwt: { issuer: "https://c", algorithms: ["HS256"] } })).toThrow(/HS256 not supported/);
  });
});

describe("generated auth for JWT providers", () => {
  for (const language of ["typescript", "go", "python"] as TargetLanguage[]) {
    for (const provider of ["auth0", "clerk", "cognito", "jwt"] as const) {
      test(`${language} / ${provider} verifies against the issuer's JWKS`, async () => {
        const code = await guardFile(language, jwt(provider));
        expect(code).toContain("https://issuer.example.com/.well-known/jwks.json");
        expect(code).toContain("AUTH_JWKS_URI");
        expect(code).toContain("RS256");
      });
    }
  }

  test("Cognito checks client_id when a token has no aud", async () => {
    for (const language of ["typescript", "go", "python"] as TargetLanguage[]) {
      expect(await guardFile(language, jwt("cognito"))).toContain("client_id");
      expect(await guardFile(language, jwt("auth0"))).not.toContain("client_id");
    }
  });
});

describe("generated wiring", () => {
  test("TypeScript lists GuardsModule so its global guards run, with or without auth", async () => {
    const [index] = await generators.typescript.generateIndexModule(entities, "rest", { auth: jwt("jwt") });
    expect(index.content).toContain("GuardsModule");
    const [noAuth] = await generators.typescript.generateIndexModule([entities[0]], "rest", {});
    expect(noAuth.content).toContain("GuardsModule");
  });

  test("TypeScript adds @CrudAuth to scoped controllers only when auth is set", async () => {
    const opts = { entity: entities[2], relationships: [], allEntities: entities, apiType: "rest", relationshipMap: {} };
    const withAuth = await generators.typescript.generateController({ ...opts, auth: jwt("jwt") });
    const ctrl = withAuth.find((f) => f.path.endsWith(".controller.ts"))!.content;
    expect(ctrl).toContain("@CrudAuth");
    expect(ctrl).toContain("organizationId: scopeFilter(req, 'organizationId'),");
    expect(ctrl).toContain("...scopePersist(req, 'organizationId', 'organizationId'),");
    expect(ctrl).toContain("import { scopeValue } from '../guards/scope.guard';");
    const without = await generators.typescript.generateController(opts);
    expect(without.find((f) => f.path.endsWith(".controller.ts"))!.content).not.toContain("@CrudAuth");
  });

  test("TypeScript @CrudAuth honors bypassRoles on every operation", async () => {
    const scoped: Entity = {
      ...entities[2],
      scopeOptions: { bypassRoles: ["support"] },
    };
    const opts = { entity: scoped, relationships: [], allEntities: entities, apiType: "rest", relationshipMap: {} };
    const files = await generators.typescript.generateController({ ...opts, auth: jwt("jwt") });
    const ctrl = files.find((f) => f.path.endsWith(".controller.ts"))!.content;
    // No operation is left out of the tenant filter.
    expect(ctrl).not.toContain("ENFORCE_ON");
    expect(ctrl).toContain("const BYPASS_ROLES: string[] = ['support'];");
    expect(ctrl).toContain("filter: (req: any) => skipScope(req) ? {} : ({");
    // The tenant on a write always comes from the caller: persist has no create exception.
    expect(ctrl).toContain("persist: (req: any) => skipScope(req) ? {} : ({");
    // A scoped caller's create only adds rows, whatever its scope path.
    expect(ctrl).toContain("insertOnly: (req: any) => !skipScope(req),");

    // A service caller (API key) skips the tenant filter on every scoped controller.
    const plain = await generators.typescript.generateController({ ...opts, entity: entities[2], auth: jwt("jwt") });
    expect(plain.find((f) => f.path.endsWith(".controller.ts"))!.content).toContain("if (req.auth?.serviceId) return true;");
  });

  test("Go create DTO does not require a scopeBy foreign key the service sets", async () => {
    const rels = [{ name: "Organization", type: "ManyToOne" as const }];
    const dto = async (auth?: AuthConfig) => {
      const [file] = await generators.go.generateDto({ entity: entities[2], relationships: rels, allEntities: entities, apiType: "rest", auth });
      return file.content;
    };
    expect(await dto(jwt("jwt"))).toContain('OrganizationID uint `json:"organizationId"`');
    expect(await dto()).toContain('`json:"organizationId" validate:"required"`');
  });

  test("ScopeGuard reads roles from the auth context", async () => {
    const files = await generators.typescript.generateGuards(entities, jwt("jwt"));
    const guard = files.find((f) => f.path === "guards/scope.guard.ts")!.content;
    expect(guard).toContain("request.auth?.roles ?? request.user?.roles");
  });

  test("ScopeGuard checks write bodies on every entity's route", async () => {
    const files = await generators.typescript.generateGuards(entities, jwt("jwt"));
    const guard = files.find((f) => f.path === "guards/scope.guard.ts")!.content;
    // Scoped or not, every entity is listed: a shared entity's body can name scoped rows.
    for (const entity of entities) expect(guard).toContain(`: '${entity.name}',`);
    expect(guard).toContain("item[scope.field] = value;");
    expect(guard).toContain("delete item[property];");
    // A create is refused only when a row has the whole key, with the tenant
    // column of that key read from the caller.
    expect(guard).toContain("const value = scope && !listed ? own : item[property];");
    expect(guard).toContain("Object.keys(chosen).length === metadata.primaryColumns.length");
    expect(guard).toContain("throw new ConflictException(");
    // A relation object for a key column is read as the column before the key is
    // checked, and a soft-deleted row has its key too.
    expect(guard).toContain("if (!relation.joinColumns.some((join) => join.isPrimary)) continue;");
    expect(guard).toContain("if (id !== undefined && !join.isVirtual) item[join.propertyName] = id;");
    expect(guard.indexOf("join.isPrimary")).toBeLessThan(guard.indexOf("const chosen"));
    expect(guard).toContain("findOne({ where: this.asColumnValues(metadata, chosen), withDeleted: true })");
    // A timestamp key is looked up as the driver wrote it.
    expect(guard).toContain("where: this.asColumnValues(repo.metadata, rowKey),");
    // A row is found by the key the route names, not by a column called id.
    expect(guard).not.toContain("params?.id");
    expect(guard).not.toContain("where: { id:");
    expect(guard).toContain("if (id !== undefined) item[join.propertyName] = id;");
    expect(guard).toContain("if (!scopeConfig) throw denied();");
  });

  test("ScopeGuard knows each scoped entity's key: id, a renamed key, or every column of a composite key", async () => {
    const keyed: Entity[] = [
      { name: "Workspace", fields: [{ name: "name", type: "text" }] },
      { name: "Note", scopeBy: "workspaceId", fields: [{ name: "body", type: "text" }] },
      { name: "Doc", scopeBy: "workspaceId", fields: [{ name: "slug", type: "text", primary: true }] },
      { name: "Page", scopeBy: "workspaceId", fields: [{ name: "slug", type: "text", primary: true }] },
    ];
    const relationshipMap = parseRelationships([
      { from: "Note", to: "Workspace", type: "ManyToOne", bi_directional: false },
      { from: "Doc", to: "Workspace", type: "ManyToOne", bi_directional: false },
      { from: "Page", to: "Workspace", type: "ManyToOne", primary: true, bi_directional: false },
    ]);
    const files = await generators.typescript.generateGuards(keyed, jwt("jwt"), relationshipMap);
    const guard = files.find((f) => f.path === "guards/scope.guard.ts")!.content;
    expect(guard).toContain("key: { 'id': 'id' },");
    expect(guard).toContain("key: { 'id': 'slug' },");
    expect(guard).toContain("key: { 'slug': 'slug', 'workspaceId': 'workspaceId' },");
  });

  test("Go registers the middleware on the /api group", async () => {
    const [routes] = await generators.go.generateIndexModule(entities, "rest", { auth: jwt("jwt") });
    expect(routes.content).toContain("r.Use(middleware.AuthMiddleware(db))");
    const [noAuth] = await generators.go.generateIndexModule(entities, "rest", {});
    expect(noAuth.content).toContain("r.Use(middleware.AuthMiddleware(db))");
  });

  test("Python makes the generated router depend on require_auth", async () => {
    const [index] = await generators.python.generateIndexModule(entities, "rest", { auth: jwt("jwt") });
    expect(index.content).toContain("dependencies=[Depends(require_auth)]");
    const [noAuth] = await generators.python.generateIndexModule(entities, "rest", {});
    expect(noAuth.content).toContain("dependencies=[Depends(require_auth)]");
  });
});

// The generated scopeValue, compiled on its own, so its reading of the request can be checked here.
const scopeValueOf = async (auth?: AuthConfig) => {
  const files = await generators.typescript.generateGuards(entities, auth);
  const guard = files.find((f) => f.path === "guards/scope.guard.ts")!.content;
  const start = guard.indexOf("export function scopeValue(");
  const end = guard.indexOf("\n}\n", start) + 3;
  const ts = require("typescript");
  const js = ts.transpileModule(guard.slice(start, end).replace("export ", ""), { compilerOptions: { target: "es2020" } }).outputText;
  // eslint-disable-next-line no-new-func
  return new Function(`${js}; return scopeValue;`)() as (request: any, key: string) => string | string[] | undefined;
};

describe("a scopeBy value that is a list (apsoai/cli#293)", () => {
  test("scopeValue returns the first list or value, and reads a list holding anything but plain values as []", async () => {
    const scopeValue = await scopeValueOf(jwt("jwt"));
    expect(scopeValue({ facilityId: ["f1", 2] }, "facilityId")).toEqual(["f1", "2"]);
    expect(scopeValue({ facilityId: [], auth: { workspaceId: "1" } }, "facilityId")).toEqual([]);
    expect(scopeValue({ facilityId: ["f1", null] }, "facilityId")).toEqual([]);
    expect(scopeValue({ facilityId: ["f1", { id: "f2" }] }, "facilityId")).toEqual([]);
    expect(scopeValue({ facilityId: [["f1"]] }, "facilityId")).toEqual([]);
    expect(scopeValue({ facilityId: "", user: { facilityId: ["f1"] } }, "facilityId")).toEqual(["f1"]);
    // An object is a filter condition, not a value: it cannot hide the list behind it.
    expect(scopeValue({ facilityId: { $ne: "f9" }, user: { facilityId: ["f1"] } }, "facilityId")).toEqual(["f1"]);
    expect((await scopeValueOf())({ facilityId: {} }, "facilityId")).toBeUndefined();
    // No list: the value as before, down to the caller's tenant.
    expect(scopeValue({ auth: { workspaceId: "7" } }, "facilityId")).toBe("7");
    expect(scopeValue({ organizationId: null, auth: { organizationId: "3", workspaceId: "7" } }, "organizationId")).toBe("3");
    expect(scopeValue({}, "facilityId")).toBeUndefined();
    // Without sign-in there is no auth context to fall back to.
    expect((await scopeValueOf())({ auth: { workspaceId: "7" } }, "facilityId")).toBeUndefined();
  });

  test("ScopeGuard checks a listed value before the body checks, and a nested path refuses a list", async () => {
    const nested: Entity[] = [...entities, { name: "Task", scopeBy: "project.organizationId", fields: [{ name: "title", type: "text" }] }];
    const files = await generators.typescript.generateGuards(nested, jwt("jwt"), { Task: [{ name: "Project", type: "ManyToOne" }] });
    const guard = files.find((f) => f.path === "guards/scope.guard.ts")!.content;
    const listCheck = guard.indexOf("this.checkListScopes(request, entityType, scopeConfig, method, path);");
    expect(listCheck).toBeGreaterThan(-1);
    expect(listCheck).toBeLessThan(guard.indexOf("await this.checkBody(request, entityType, scopeConfig);"));
    expect(guard).not.toContain("getScopeValue");
    expect(guard).toContain("if (method === 'PATCH') continue;");
    expect(guard).toContain("if (column == null || !expectedValue.includes(String(column))) {");
    expect(guard).toMatch(/if \(Array\.isArray\(value\)\) {\s*throw new ForbiddenException\('You do not have access to this resource'\);/);
  });

  test("RelationAccess reads the scope guard's value, and needs no scope guard when nothing is scoped", async () => {
    const relationshipMap = { Organization: [{ name: "Project", type: "OneToMany" as const }], Project: [{ name: "Organization", type: "ManyToOne" as const }] };
    const scoped = await generators.typescript.generateGuards(entities, jwt("jwt"), relationshipMap);
    const interceptor = scoped.find((f) => f.path === "guards/relations.interceptor.ts")!.content;
    expect(interceptor).toContain("import { scopeValue } from './scope.guard';");
    expect(interceptor).toContain("{ field, operator: '$in', value }");
    const shared = entities.map(({ scopeBy: _scopeBy, ...entity }) => entity);
    const plain = await generators.typescript.generateGuards(shared, { ...jwt("jwt") }, relationshipMap);
    const unscoped = plain.find((f) => f.path === "guards/relations.interceptor.ts");
    if (unscoped) expect(unscoped.content).not.toContain("from './scope.guard'");
    expect(plain.some((f) => f.path === "guards/scope.guard.ts")).toBe(false);
  });
});


// A decorator that does nothing, for the guard's stubbed framework imports.
const noDecoration = () => null;
const decorator = () => noDecoration;
// A member of organization 1 whose allowed facilityId list is the one given.
const listRequest = (method: string, body: any, list: string[] = ["f1", "f2"], params: any = {}) => ({
  method,
  body,
  params,
  facilityId: list,
  auth: { workspaceId: "1", organizationId: "1", roles: [] },
});
// The generated ScopeGuard, compiled with its framework imports stubbed, so its
// body checks can run against rows held in memory.
const listEntities: Entity[] = [
  { name: "Organization", fields: [{ name: "name", type: "text" }] },
  { name: "Facility", scopeBy: "organizationId", fields: [{ name: "name", type: "text" }] },
  { name: "Visit", scopeBy: ["organizationId", "facilityId"], fields: [{ name: "title", type: "text" }] },
  { name: "VisitNote", scopeBy: ["organizationId", "facilityId"], fields: [{ name: "title", type: "text" }] },
];
const compiledGuard = async (guardEntities = listEntities) => {
  const files = await generators.typescript.generateGuards(guardEntities, jwt("jwt"));
  const source = files.find((f) => f.path === "guards/scope.guard.ts")!.content;
  const ts = require("typescript");
  const js = ts.transpileModule(source, {
    compilerOptions: { target: "es2020", module: ts.ModuleKind.CommonJS, experimentalDecorators: true },
  }).outputText;
  class Forbidden extends Error {}
  const stubs: Record<string, any> = {
    "@nestjs/common": { BadRequestException: Error, ConflictException: Error, ForbiddenException: Forbidden, Injectable: decorator },
    "@nestjs/core": { Reflector: class {} },
    "@nestjs/typeorm": { InjectRepository: decorator },
    typeorm: { DataSource: class {}, Repository: class {} },
  };
  const mod = { exports: {} as any };
  // eslint-disable-next-line no-new-func
  new Function("require", "module", "exports", js)((name: string) => stubs[name] ?? {}, mod, mod.exports);
  return { ...mod.exports, Forbidden };
};
const fkColumn = (property: string, target: any) => ({
  propertyName: property.replace(/Id$/, ""),
  isManyToOne: true,
  joinColumns: [{ propertyName: property, referencedColumn: { propertyName: "id" }, isPrimary: false, isVirtual: false }],
  inverseEntityMetadata: target,
});
const memoryRepo = (rows: any[]) => ({
  metadata: { findColumnWithPropertyName: () => null },
  findOne: async ({ where }: any) => rows.find((r) => Object.entries(where).every(([k, v]) => String(r[k]) === String(v))) ?? null,
});
const listWorld = async () => {
  const exported = await compiledGuard();
  const facilityMeta = { name: "Facility", primaryColumns: [{ propertyName: "id" }] };
  const noteMeta = { name: "VisitNote", primaryColumns: [{ propertyName: "id" }] };
  const visitMeta = {
    name: "Visit",
    primaryColumns: [{ propertyName: "id", isGenerated: true }],
    relations: [fkColumn("facilityId", facilityMeta), { propertyName: "visitNotes", isOneToMany: true, joinColumns: [], inverseEntityMetadata: noteMeta }],
    findColumnWithPropertyName: () => null,
  };
  const facilities = [{ id: "f1", organizationId: "1" }, { id: "fx", organizationId: "2" }];
  const notes = [
    { id: "n1", organizationId: "1", facilityId: "f1" },
    { id: "n3", organizationId: "1", facilityId: "f3" },
  ];
  const visits = [
    { id: "v1", organizationId: "1", facilityId: "f1", visitNotes: notes },
    { id: "v2", organizationId: "1", facilityId: "f1", visitNotes: [notes[0]] },
  ];
  const repos: Record<string, any> = { Facility: memoryRepo(facilities), VisitNote: memoryRepo(notes), Visit: memoryRepo(visits) };
  const guard = Object.create(exported.ScopeGuard.prototype);
  guard.facilityRepository = repos.Facility;
  guard.visitNoteRepository = repos.VisitNote;
  guard.visitRepository = repos.Visit;
  guard.dataSource = {
    getMetadata: (name: string) => (name === "Visit" ? visitMeta : { relations: [], primaryColumns: [] }),
    getRepository: (name: string) => repos[name],
  };
  const route = Object.entries(exported.ROUTE_ENTITIES as Record<string, string>).find(([, name]) => name === "Visit")![0];
  const scope = exported.ENTITY_SCOPES[route];
  const denied = async (run: () => unknown) => {
    try {
      await run();
    } catch (error) {
      return error instanceof exported.Forbidden;
    }
    return false;
  };
  return { guard, route, scope, request: listRequest, denied };
};

describe("a list-scoped write body (apsoai/cli#293, review round 1)", () => {
  test("[293.5] a single-row write checks the body's own value even when it carries a bulk array", async () => {
    const { guard, route, scope, request, denied } = await listWorld();
    const check = (method: string, path: string, body: any) => () => guard.checkListScopes(request(method, body), route, scope, method, path);
    expect(await denied(check("POST", "/Visits", { title: "x", facilityId: "f3", bulk: [{ facilityId: "f1" }] }))).toBe(true);
    expect(await denied(check("POST", "/Visits", { title: "x", facilityId: "f3", bulk: [] }))).toBe(true);
    expect(await denied(check("PATCH", "/Visits/:id", { facilityId: "f3", bulk: [] }))).toBe(true);
    expect(await denied(check("PUT", "/Visits/:id", { title: "x", facilityId: "f3", bulk: [{ facilityId: "f1" }] }))).toBe(true);
    expect(await denied(check("POST", "/Visits", { title: "x", facilityId: "f1", bulk: [{ facilityId: "f3" }] }))).toBe(false);
  });

  test("[293.15] a bulk create checks each row under bulk and needs the array", async () => {
    const { guard, route, scope, request, denied } = await listWorld();
    const check = (body: any) => () => guard.checkListScopes(request("POST", body), route, scope, "POST", "/Visits/bulk");
    expect(await denied(check({ bulk: [{ facilityId: "f1" }, { facilityId: "f2" }] }))).toBe(false);
    expect(await denied(check({ bulk: [{ facilityId: "f1" }, { facilityId: "f3" }] }))).toBe(true);
    expect(await denied(check({ facilityId: "f1" }))).toBe(true);
  });

  test("[293.18] a list-scoped foreign key must name a row the caller can read", async () => {
    const { guard, route, scope, request, denied } = await listWorld();
    const body = (facilityId: string) => request("POST", { title: "x", facilityId }, ["f1", "fx"]);
    expect(await denied(() => guard.checkBody(body("fx"), route, scope))).toBe(true);
    expect(await denied(() => guard.checkBody(body("f1"), route, scope))).toBe(false);
  });

  test("an update that replaces a to-many relation is refused when a row linked now is outside the list", async () => {
    const { guard, route, scope, request, denied } = await listWorld();
    const update = (id: string) => request("PATCH", { visitNotes: [{ id: "n1" }] }, ["f1", "f2"], { id });
    expect(await denied(() => guard.checkBody(update("v1"), route, scope))).toBe(true);
    expect(await denied(() => guard.checkBody(update("v2"), route, scope))).toBe(false);
  });
});

describe("a to-many relation onto a list-scoped child (apsoai/cli#293, review round 2)", () => {
  test("[293.12] a write to a parent cannot move a listed child to a parent key outside the caller's list", async () => {
    const { guard, scope: visitScope, request, denied } = await listWorld();
    const exported = await compiledGuard();
    const visitMeta = { name: "Visit", primaryColumns: [{ propertyName: "id" }] };
    const facilityMeta = {
      name: "Facility",
      primaryColumns: [{ propertyName: "id", isGenerated: true }],
      findColumnWithPropertyName: () => null,
      relations: [
        {
          propertyName: "visits",
          isOneToMany: true,
          joinColumns: [],
          inverseEntityMetadata: visitMeta,
          inverseRelation: { joinColumns: [{ propertyName: "facilityId", referencedColumn: { propertyName: "id" } }] },
        },
      ],
    };
    const facilities = [
      { id: "f2", organizationId: "1", visits: [] },
      { id: "f9", organizationId: "1", visits: [] },
    ];
    const visits = [{ id: "v1", organizationId: "1", facilityId: "f1" }];
    const repos: Record<string, any> = { Facility: memoryRepo(facilities), Visit: memoryRepo(visits) };
    guard.facilityRepository = repos.Facility;
    guard.visitRepository = repos.Visit;
    guard.dataSource = {
      getMetadata: (name: string) => (name === "Facility" ? facilityMeta : { relations: [], primaryColumns: [] }),
      getRepository: (name: string) => repos[name],
    };
    const route = Object.entries(exported.ROUTE_ENTITIES as Record<string, string>).find(([, name]) => name === "Facility")![0];
    const scope = exported.ENTITY_SCOPES[route];
    expect(visitScope).toBeDefined();
    const write = (method: string, params: any = {}) => () =>
      guard.checkBody(request(method, { name: "x", visits: [{ id: "v1" }] }, ["f1", "f2"], params), route, scope);
    expect(await denied(write("POST"))).toBe(true);
    expect(await denied(write("PATCH", { id: "f9" }))).toBe(true);
    expect(await denied(write("PUT", { id: "f9" }))).toBe(true);
    expect(await denied(write("PATCH", { id: "f2" }))).toBe(false);
  });
});

const persistenceWorld = async (single = false, generatedScope = false) => {
  const { DataSource, EntitySchema } = await import("typeorm");
  const { PGliteDriver } = await import("typeorm-pglite");
  const relation = single ? "visit" : "visits";
  const exported = await compiledGuard([
    { name: "Facility", scopeBy: "id" },
    { name: "Visit", scopeBy: generatedScope ? "id" : ["organizationId", "facilityId"] },
  ]);
  const db = await new DataSource({
    type: "postgres",
    driver: new PGliteDriver().driver,
    synchronize: true,
    entities: [
      new EntitySchema<any>({
        name: "Facility",
        columns: { id: { type: "text", primary: true } },
        relations: { [relation]: { type: single ? "one-to-one" : "one-to-many", target: "Visit", inverseSide: "facility" } },
      }),
      new EntitySchema<any>({
        name: "Visit",
        columns: {
          id: { type: Number, primary: true, generated: true },
          organizationId: { type: Number },
          facilityId: { type: "text", nullable: true },
        },
        relations: {
          facility: { type: single ? "one-to-one" : "many-to-one", target: "Facility", inverseSide: relation, joinColumn: { name: "facilityId" }, nullable: true },
        },
      }),
    ],
  }).initialize();
  const facilities = db.getRepository("Facility");
  const visits = db.getRepository("Visit");
  const guard = Object.create(exported.ScopeGuard.prototype);
  Object.assign(guard, { dataSource: db, facilityRepository: facilities, visitRepository: visits, reflector: { getAllAndOverride: () => false } });
  const check = async (request: any, path: string) => {
    request.route = { path };
    await guard.canActivate({ getHandler: () => null, getClass: () => null, switchToHttp: () => ({ getRequest: () => request }) });
  };
  return { db, facilities, visits, check, relation, Forbidden: exported.Forbidden };
};

describe("list-scoped values written by TypeORM (apsoai/cli#293, rescue)", () => {
  test.each([false, true])("a parent link checks the scalar-scoped key that will be saved (inverse one-to-one: %s)", async (single) => {
    const { db, facilities, visits, check, relation, Forbidden } = await persistenceWorld(single);
    try {
      await facilities.save({ id: "f1" });
      const visit = await visits.save({ organizationId: 1, facilityId: "f1" });
      const links = (ids: number[]) => single ? (ids.length > 0 ? { id: ids[0] } : null) : ids.map((id) => ({ id }));
      const create = (callerId: string, submittedId: string, allowed = ["f1"]) => ({
        ...listRequest("POST", { id: submittedId, [relation]: links([visit.id]) }, allowed),
        id: callerId,
      });
      // Scope injection will replace f1 with f9 before TypeORM writes the child.
      await expect(check(create("f9", "f1"), "/Facilities")).rejects.toBeInstanceOf(Forbidden);
      expect(await facilities.findOneBy({ id: "f9" })).toBeNull();
      expect(await visits.findOneByOrFail({ id: visit.id })).toMatchObject({ facilityId: "f1" });

      const allowed = create("f2", "f9", ["f1", "f2"]);
      await check(allowed, "/Facilities");
      await facilities.save(allowed.body);
      expect(await visits.findOneByOrFail({ id: visit.id })).toMatchObject({ facilityId: "f2" });
    } finally {
      await db.destroy();
    }
  });

  test.each([false, true])("removing a child cannot clear its list-scoped foreign key (inverse one-to-one: %s)", async (single) => {
    const { db, facilities, visits, check, relation, Forbidden } = await persistenceWorld(single);
    try {
      await facilities.save({ id: "f2" });
      const visit = await visits.save({ organizationId: 1, facilityId: "f2" });
      const links = (ids: number[]) => single ? (ids.length > 0 ? { id: ids[0] } : null) : ids.map((id) => ({ id }));
      for (const method of ["PATCH", "PUT"]) {
        const remove = { ...listRequest(method, { [relation]: links([]) }, ["f2"], { id: "f2" }), id: "f2" };
        await expect(check(remove, "/Facilities/:id")).rejects.toBeInstanceOf(Forbidden);
        expect(await visits.findOneByOrFail({ id: visit.id })).toMatchObject({ facilityId: "f2" });
      }
      const keep = { ...listRequest("PATCH", { [relation]: links([visit.id]) }, ["f2"], { id: "f2" }), id: "f2" };
      await check(keep, "/Facilities/:id");
      await facilities.save(keep.body);
      expect(await visits.findOneByOrFail({ id: visit.id })).toMatchObject({ facilityId: "f2" });
      if (!single) {
        const second = await visits.save({ organizationId: 1, facilityId: "f2" });
        const partial = { ...listRequest("PATCH", { visits: [{ id: visit.id }] }, ["f2"], { id: "f2" }), id: "f2" };
        await expect(check(partial, "/Facilities/:id")).rejects.toBeInstanceOf(Forbidden);
        expect(await visits.findOneByOrFail({ id: second.id })).toMatchObject({ facilityId: "f2" });
      }
    } finally {
      await db.destroy();
    }
  });

  test("a create cannot replace a checked list-scoped primary key with a generated one", async () => {
    const { db, visits, check, Forbidden } = await persistenceWorld(false, true);
    try {
      const create = { ...listRequest("POST", { id: 42, organizationId: 1 }), id: ["42"] };
      await expect(check(create, "/Visits")).rejects.toBeInstanceOf(Forbidden);
      const outside = { ...listRequest("POST", { id: 43, organizationId: 1 }), id: ["42"] };
      await expect(check(outside, "/Visits")).rejects.toBeInstanceOf(Forbidden);
      const bulk = { ...listRequest("POST", { bulk: [{ id: 43, organizationId: 1 }, { id: 44, organizationId: 1 }] }), id: ["43", "44"] };
      await expect(check(bulk, "/Visits/bulk")).rejects.toBeInstanceOf(Forbidden);
      expect(await visits.count()).toBe(0);
    } finally {
      await db.destroy();
    }
  });
});

describe("a direct scope field that is also a nested path's foreign key (apsoai/cli#293, review round 1)", () => {
  test("@CrudAuth applies both conditions instead of letting the nested one replace the list", async () => {
    const nested: Entity[] = [
      ...entities,
      { name: "Task", scopeBy: ["projectId", "project.organizationId"], fields: [{ name: "title", type: "text" }] },
    ];
    const relationshipMap = { Task: [{ name: "Project", type: "ManyToOne" as const }] };
    const opts = { entity: nested[3], relationships: relationshipMap.Task, allEntities: nested, apiType: "rest", relationshipMap, auth: jwt("jwt") };
    const files = await generators.typescript.generateController(opts as any);
    const ctrl = files.find((f) => f.path.endsWith(".controller.ts"))!.content;
    expect(ctrl).toMatch(/\$and: \[\s*{\s*projectId: scopeFilter\(req, 'projectId'\),\s*},\s*nestedScope\(req, 'projectId'\),\s*]/);
    expect(ctrl).not.toContain("...nestedScope(req, 'projectId')");
  });
});

describe("the API key check built into every service", () => {
  test("is generated in every language, with and without an auth block", async () => {
    for (const language of ["typescript", "go", "python"] as TargetLanguage[]) {
      for (const auth of [undefined, jwt("jwt")]) {
        const code = await keyFile(language, auth);
        for (const name of [
          "APSO_API_KEY",
          "APSO_SERVICE_TOKEN_JWKS_URL",
          "APSO_SERVICE_TOKEN_ISSUER",
          "APSO_SERVICE_ID",
          "APSO_LOCAL",
          "AWS_LAMBDA_FUNCTION_NAME",
          "x-api-key",
          "x-apso-service-token",
          "x-request-id",
          "ES256",
        ])
          expect(code).toContain(name);
      }
    }
  });

  test("TypeScript runs it as the first global guard and records the caller for logging", async () => {
    const files = await generators.typescript.generateGuards([entities[0]]);
    const module = files.find((f) => f.path === "guards/guards.module.ts")!.content;
    expect(module).toContain("useExisting: ApiKeyGuard");
    const guard = files.find((f) => f.path === "guards/key.guard.ts")!.content;
    // A key caller is logged by key id, an Apso user the gateway vouches for by user id.
    expect(guard).toContain("caller: { type: 'service', ...(userId ? { userId } : { keyId: caller.serviceId }) }");
    expect(guard).toContain("/^(apikey|user):.+$/");
    expect(guard).toContain("request.apso = { ...request.apso, denied }");
    expect(guard).toContain("export const Public");
  });

  test('the removed "api-key" provider fails with what replaced it', () => {
    expect(() => assertSignInProvider({ provider: "api-key" })).toThrow(/was removed.*APSO_API_KEY.*x-api-key/);
    expect(() => authProviders(jwt("jwt"))).not.toThrow();
    expect(() => assertSignInProvider()).not.toThrow();
  });

  test("ensureDevKey writes a key and the local flag to .env once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-devkey-"));
    fs.writeFileSync(path.join(dir, ".env"), "PORT=3000");
    const key = ensureDevKey(dir);
    const env = fs.readFileSync(path.join(dir, ".env"), "utf8");
    expect(key).toMatch(/^apso_dev_[\da-f]{48}$/);
    expect(env).toContain(`PORT=3000\n`);
    expect(env).toContain(`APSO_API_KEY=${key}\n`);
    expect(env).toContain("APSO_LOCAL=1\n");
    expect(ensureDevKey(dir)).toBeUndefined();
    expect(fs.readFileSync(path.join(dir, ".env"), "utf8")).toBe(env);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("better-auth is a JWT preset; the session providers are gone", () => {
  const url = "https://app.example.com/api/auth";
  const betterAuth: AuthConfig = { provider: "better-auth", url };

  test("issuer and JWKS URL default from the base URL, EdDSA is always accepted", () => {
    expect(resolveJwtAuth({ provider: "better-auth", url: `${url}/` })).toMatchObject({
      provider: "better-auth",
      issuer: url,
      jwksUri: `${url}/jwks`,
      algorithms: ["EdDSA"],
      audience: undefined,
      claims: { userId: "sub", email: "email", workspaceId: "activeOrganizationId", roles: "roles", permissions: "permissions" },
    });
    const custom = resolveJwtAuth({
      ...betterAuth,
      jwt: { issuer: "https://id.example.com", audience: "api", jwksUri: "https://cdn.example.com/jwks.json", algorithms: ["ES256"] },
      claims: { workspaceId: "org", roles: "role" },
    });
    expect(custom).toMatchObject({ issuer: "https://id.example.com", audience: "api", jwksUri: "https://cdn.example.com/jwks.json", algorithms: ["EdDSA", "ES256"] });
    expect(custom.claims).toMatchObject({ workspaceId: "org", roles: "role" });
  });

  test("generate fails, naming the replacement, without a URL and for custom-db-session", () => {
    expect(() => authProviders({ provider: "better-auth" } as any)).toThrow(/auth.url is required.*no longer looks sessions up.*JWT plugin/);
    expect(() => authProviders({ provider: "better-auth", url: "app.example.com" } as any)).toThrow(/auth.url is required/);
    expect(() => authProviders({ provider: "custom-db-session" } as any)).toThrow(/"custom-db-session" was removed.*Use "jwt".*or "better-auth" with auth.url/);
  });

  test("can be listed with other providers, but not with one that uses its origin as issuer", () => {
    const staff: AuthConfig = { provider: "jwt", jwt: { issuer: "https://staff.example.com" } };
    expect(authProviders([betterAuth, staff])).toHaveLength(2);
    expect(() => authProviders([betterAuth, { provider: "jwt", jwt: { issuer: "https://app.example.com" } }])).toThrow(/issuer "https:\/\/app.example.com" twice/);
  });

  test("every language verifies it as a JWT: both issuers, EdDSA, azp on at+jwt, no session lookup", async () => {
    for (const language of ["typescript", "python", "go"] as TargetLanguage[]) {
      const guard = await guardFile(language, betterAuth);
      for (const text of [url, `${url}/jwks`, "EdDSA", "at+jwt", "azp", "activeOrganizationId"]) expect(guard).toContain(text);
      expect(guard).not.toMatch(/session_token|sessionRepository|\.cookies/);
    }
    const files = await generators.typescript.generateGuards([{ ...entities[2], mcp: true }], betterAuth);
    const guard = files.find((f) => f.path === "guards/auth.guard.ts")!.content;
    expect(guard).toContain("authorizationServers: PROVIDERS.map((p) => p.issuer)");
    // Other providers' guards carry none of the Better Auth rules.
    expect(await guardFile("typescript", jwt("auth0"))).not.toContain("at+jwt");
  });

  test("Go and Python keep Better Auth's storage entities to service callers", async () => {
    const stored: Entity[] = [
      ...entities,
      { name: "session", fields: [{ name: "token", type: "text" }] },
      { name: "AccountUser", fields: [{ name: "role", type: "text" }] },
    ];
    const goFiles = await generators.go.generateGuards(stored, betterAuth);
    const go = goFiles.find((f) => f.path === "middleware/auth.go")!.content;
    expect(go).toContain('var authEntityRoutes = map[string]bool{"sessions": true, "account-users": true}');
    expect(go).toContain("This route is for service callers only");
    const pythonFiles = await generators.python.generateGuards(stored, betterAuth);
    const python = pythonFiles.find((f) => f.path === "auth.py")!.content;
    expect(python).toContain('AUTH_ENTITY_ROUTES = {"sessions", "accountusers"}');
    expect(python).toContain("HTTP_403_FORBIDDEN");
    // Nothing is generated for it without the provider.
    for (const language of ["go", "python"] as TargetLanguage[])
      expect(await guardFile(language, jwt("auth0"))).not.toMatch(/authEntityRoutes|AUTH_ENTITY_ROUTES/);
  });
});

const pyProject = (deps: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-pydep-"));
  fs.writeFileSync(path.join(dir, "pyproject.toml"), `[project]\nname = "x"\n${deps}\n\n[project.optional-dependencies]\ndev = [\n    "pytest",\n]\n`);
  return dir;
};
const readPyProject = (dir: string) => fs.readFileSync(path.join(dir, "pyproject.toml"), "utf8");

describe("addMissingPythonDep", () => {
  const project = pyProject;
  const read = readPyProject;

  test("adds to a multi-line list without breaking extras like uvicorn[standard]", () => {
    const dir = project('dependencies = [\n    "fastapi>=0.109.0",\n    "uvicorn[standard]>=0.27.0",\n]');
    expect(addMissingPythonDep(dir, "PyJWT[crypto]>=2.8.0")).toBe(true);
    expect(read(dir)).toContain('    "uvicorn[standard]>=0.27.0",\n    "PyJWT[crypto]>=2.8.0",\n]');
    expect(read(dir)).toContain('dev = [\n    "pytest",\n]');
    expect(addMissingPythonDep(dir, "pyjwt>=2.9")).toBe(false);
  });

  test("adds to a one-line list", () => {
    const dir = project('dependencies = ["fastapi"]');
    expect(addMissingPythonDep(dir, "PyJWT[crypto]>=2.8.0")).toBe(true);
    expect(read(dir)).toContain('dependencies = ["fastapi",\n    "PyJWT[crypto]>=2.8.0",\n]');
    expect(read(dir)).toContain('dev = [\n    "pytest",\n]');
  });
});

describe("scopeBy in Go and Python services", () => {
  const project = entities[2];
  const opts = (auth?: AuthConfig) => ({
    entity: project,
    relationships: [],
    allEntities: entities,
    apiType: "rest",
    relationshipMap: {},
    auth,
  });

  test("Go filters every query by the caller's tenant only when auth is set", async () => {
    const [scoped] = await generators.go.generateService(opts(jwt("jwt")));
    expect(scoped.content).toContain('s.scoped(ctx, query, "find")');
    // The column keeps its .apsorc name, as the DDL writer creates it.
    expect(scoped.content).toContain('"organizationId": a.WorkspaceID');
    expect(scoped.content).toContain('CAST("`+table+`"."`+col+`" AS TEXT)');
    expect(scoped.content).toContain('setFromString(&item, "OrganizationID", v)');
    const [open] = await generators.go.generateService(opts());
    expect(open.content).not.toContain("scoped(");
  });

  test("Go emits the shared scope helpers when an entity is scoped", async () => {
    const files = await generators.go.generateGuards(entities, jwt("jwt"));
    expect(files.map((f) => f.path)).toEqual(
      expect.arrayContaining(["services/scope.go", "handlers/scope.go"])
    );
  });

  test("TypeScript services leave update and replace to the library, which applies the tenant filter", async () => {
    const [service] = await generators.typescript.generateService(opts(jwt("jwt")));
    expect(service.content).toContain("extends TypeOrmCrudService");
    expect(service.content).not.toContain("updateOne");
    expect(service.content).not.toContain("replaceOne");
  });

  test("Python loads a relation only when a request joins it", async () => {
    const [model] = await generators.python.generateEntity({ ...opts(jwt("jwt")), relationships: [{ name: "Organization", type: "ManyToOne" }] } as any);
    expect(model.content).toContain('lazy="raise"');
    expect(model.content).not.toContain('lazy="selectin"');
  });

  test("Python scopes the query builder and the router passes the caller", async () => {
    const [service] = await generators.python.generateService(opts(jwt("jwt")));
    expect(service.content).toContain('"organizationId": a.workspace_id');
    expect(service.content).toContain('self._qb("find")');
    const [open] = await generators.python.generateService(opts());
    expect(open.content).not.toContain("_scope_values");
    const [router] = await generators.python.generateController({ ...opts(), relationshipMap: {} });
    expect(router.content).toContain('Service(db, getattr(request.state, "auth", None))');
  });
});

describe("guard regeneration (cli#129)", () => {
  test("JWT guards render the same when nothing changed", async () => {
    for (const auth of [jwt("auth0")]) {
      const first = await guardFile("typescript", auth);
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      expect(first).toContain("AuthGuard");
      expect(first).not.toContain("Generated at");
      expect(await guardFile("typescript", auth)).toBe(first);
    }
  });
});

describe("a list of providers", () => {
  const a: AuthConfig = { provider: "jwt", jwt: { issuer: "https://staff.example.com" }, claims: { workspaceId: "org" } };
  const b: AuthConfig = { provider: "auth0", jwt: { issuer: "https://customers.example.com/", audience: "api" }, claims: { workspaceId: "tenant.id" } };

  test("a single object and a one-item list are the same thing", () => {
    expect(authProviders(a)).toEqual([a]);
    expect(authProviders([a])).toEqual([a]);
    expect(authProviders()).toEqual([]);
  });

  test("lists that cannot be generated fail with the reason", () => {
    expect(() => authProviders([])).toThrow(/empty list/);
    expect(() => authProviders([a, a])).toThrow(/issuer "https:\/\/staff.example.com" twice/);
    expect(() => authProviders([a, { provider: "api-key" } as any])).toThrow(/was removed/);
    expect(() => authProviders([a, { ...b, jwt: { issuer: "" } }])).toThrow(/issuer is required/);
  });

  test("every language checks each issuer with its own settings", async () => {
    for (const language of ["typescript", "python", "go"] as TargetLanguage[]) {
      const files = await generators[language].generateGuards(entities, [a, b]);
      const guard = files.find((f) => /auth\.(guard\.ts|py|go)$/.test(f.path))!.content;
      for (const text of ["https://staff.example.com", "https://customers.example.com/", "tenant.id", "AUTH_JWT_ISSUER"])
        expect(guard).toContain(text);
    }
    const files = await generators.typescript.generateGuards([{ ...entities[2], mcp: true }], [a, b]);
    expect(files.find((f) => f.path === "guards/auth.guard.ts")!.content).toContain(
      "authorizationServers: PROVIDERS.map((p) => p.issuer)"
    );
  });
});

describe("tenant-scoped entities and a provider with no tenant claim", () => {
  const issuer = "https://issuer.example.com/";
  const plain: AuthConfig = { provider: "jwt", jwt: { issuer } };

  test("warns once per provider, naming the entities and the fix", () => {
    expect(tenantClaimWarnings(entities, plain)).toEqual([
      `auth provider "jwt" (${issuer}) has no tenant claim, but Project is tenant-scoped. Tokens from this provider will get 403 "No tenant in the auth context" on that entity. Set auth.claims.organizationId to the claim that holds the tenant.`,
    ]);
    const many = ["Invoice", "Customer", "Order", "Ticket", "Note"].map((name) => ({
      name,
      scopeBy: "organizationId",
      // Still warned: only the listed roles skip the scope.
      scopeOptions: { bypassRoles: ["support"] },
      fields: [],
    }));
    const [warning, ...rest] = tenantClaimWarnings(many, [
      plain,
      { provider: "auth0", jwt: { issuer: "https://b.example.com/" }, claims: { workspaceId: "org" } },
    ]);
    expect(rest).toEqual([]);
    expect(warning).toContain("but Invoice, Customer and 3 more are tenant-scoped");
    expect(warning).toContain("Set claims.organizationId on that provider");
  });

  test("does not warn when a claim is set, by the config or by the provider's defaults", () => {
    expect(tenantClaimWarnings(entities, { ...plain, claims: { organizationId: "org_id" } })).toEqual([]);
    expect(tenantClaimWarnings(entities, { provider: "clerk", jwt: { issuer } })).toEqual([]);
    // Better Auth has a default tenant claim name; mapping it to nothing is warned like any other provider.
    const betterAuth = { provider: "better-auth" as const, url: "https://app.example.com/api/auth" };
    expect(tenantClaimWarnings(entities, betterAuth)).toEqual([]);
    expect(tenantClaimWarnings(entities, { ...betterAuth, claims: { workspaceId: "" } })).toHaveLength(1);
    expect(tenantClaimWarnings(entities)).toEqual([]);
  });

  test("does not warn with no tenant-scoped entities", () => {
    expect(tenantClaimWarnings(entities.slice(0, 2), plain)).toEqual([]);
    expect(tenantClaimWarnings([{ name: "Draft", scopeBy: "userId", fields: [] }], plain)).toEqual([]);
  });
});
