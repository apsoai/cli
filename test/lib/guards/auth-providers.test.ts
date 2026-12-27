/* eslint-disable no-await-in-loop -- each language is checked in turn */
import { expect, describe, test } from "@jest/globals";
import { spawnSync } from "child_process";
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
        expect(code.includes("CLERK_SECRET_KEY")).toBe(provider === "clerk");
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
    expect(ctrl).toContain("organizationId: scopeFilter(req, 'organizationId', 'text'),");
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
  const start = guard.indexOf("function scopeListText(");
  const end = guard.indexOf("\n}\n", guard.indexOf("export function scopeValue(")) + 3;
  const ts = require("typescript");
  const js = ts.transpileModule(guard.slice(start, end).replace(/^export /gm, ""), { compilerOptions: { target: "es2020" } }).outputText;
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
    expect(listCheck).toBeLessThan(guard.indexOf("await this.checkBody(request, entityType, scopeConfig, operation, scoped?.key);"));
    expect(guard).not.toContain("getScopeValue");
    expect(guard).toContain("if (method === 'PATCH') continue;");
    expect(guard).toContain("if (column == null || !scopeListIncludes(expectedValue, column, scope.kind)) {");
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
    "@nestjs/common": { BadRequestException: Error, ConflictException: Error, ForbiddenException: Forbidden, Injectable: decorator, createParamDecorator: decorator },
    "@nestjs/core": { Reflector: class {} },
    "@nestjs/typeorm": { InjectRepository: decorator },
    typeorm: { DataSource: class {}, Repository: class {} },
    "./request": runGenerated(files.find((f) => f.path === "guards/request.ts")!.content, {}),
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
  test("[293.21] a write to a parent cannot move a listed child to a parent key outside the caller's list", async () => {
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
    expect(ctrl).toMatch(/\$and: \[\s*{\s*projectId: scopeFilter\(req, 'projectId', 'integer'\),\s*},\s*nestedScope\(req, 'projectId'\),\s*]/);
    expect(ctrl).not.toContain("...nestedScope(req, 'projectId')");
  });
});

// The scenarios of features/293.feature, run against the generated code: the
// ScopeGuard, the controller's @CrudAuth filter and persist, and RelationAccess,
// each compiled from what apso generate writes, with rows held in memory.
const scenarioEntities: Entity[] = [
  { name: "Organization", fields: [{ name: "name", type: "text" }] },
  { name: "Facility", primaryKeyType: "text", scopeBy: "organizationId", fields: [{ name: "organizationId", type: "integer" }] },
  {
    name: "Visit",
    scopeBy: ["organizationId", "facilityId"],
    scopeOptions: { bypassRoles: ["support"] },
    fields: [{ name: "title", type: "text", nullable: true }, { name: "organizationId", type: "integer" }],
  },
  {
    name: "VisitNote",
    scopeBy: ["organizationId", "facilityId"],
    fields: [{ name: "title", type: "text", nullable: true }, { name: "organizationId", type: "integer" }, { name: "facilityId", type: "text" }],
  },
  { name: "VisitComment", scopeBy: "visit.facilityId", fields: [{ name: "body", type: "text", nullable: true }] },
  { name: "Project", scopeBy: "organizationId", fields: [{ name: "title", type: "text" }, { name: "organizationId", type: "integer" }] },
];
const scenarioRelations: any = {
  Facility: [{ name: "Visit", type: "OneToMany" }],
  Visit: [
    { name: "Facility", type: "ManyToOne" },
    { name: "VisitNote", type: "OneToMany" },
    { name: "VisitComment", type: "OneToMany" },
  ],
  VisitNote: [{ name: "Visit", type: "ManyToOne" }],
  VisitComment: [{ name: "Visit", type: "ManyToOne" }],
};

/** Runs generated TypeScript with its imports stubbed; any unknown import is a no-op decorator. */
const runGenerated = (source: string, modules: Record<string, any>, globals: Record<string, unknown> = {}) => {
  const ts = require("typescript");
  const js = ts.transpileModule(source, {
    compilerOptions: { target: "es2020", module: ts.ModuleKind.CommonJS, experimentalDecorators: true, emitDecoratorMetadata: false },
  }).outputText;
  const anything: any = new Proxy(class Stub {}, {
    get: (_target, key) => (key === "__esModule" ? false : anything),
    apply: () => anything,
    construct: () => ({}),
  });
  const mod = { exports: {} as any };
  // eslint-disable-next-line no-new-func
  new Function("require", "module", "exports", ...Object.keys(globals), js)(
    (name: string) => modules[name] ?? anything, mod, mod.exports, ...Object.values(globals)
  );
  return mod.exports;
};

describe("Clerk membership permissions", () => {
  const issuer = "https://issuer.example.com/";
  const membership = {
    organization: { id: "org_1" },
    public_user_data: { user_id: "user_1" }, // eslint-disable-line camelcase
    role: "org:admin",
  };
  const sessionClaims = { o: membership.organization };
  const resource = "https://api.example.test/mcp";
  const check = async (data?: unknown[], key = "mock", claims: Record<string, unknown> = sessionClaims, mcp = false) => {
    const config = mcp ? { provider: "clerk" as const, jwt: { issuer } } : jwt("clerk");
    const files = await generators.typescript.generateGuards(
      [{ ...entities[2], mcp, permissions: { delete: ["admin"] } }], config
    );
    const source = (name: string) => files.find((f) => f.path === "guards/" + name + ".guard.ts")!.content;
    const calls: string[] = [];
    const modules = {
      "@nestjs/common": { Injectable: decorator },
      jose: {
        createRemoteJWKSet: () => ({}),
        decodeJwt: () => ({ iss: issuer }),
        jwtVerify: async (_token: string, _keys: unknown, options: { audience: string[]; requiredClaims: string[] }) => {
          if (!mcp) expect(options.audience).toContain("api");
          expect(options.requiredClaims).toContain("exp");
          return {
            protectedHeader: { typ: claims.org_id ? "at+jwt" : "JWT" },
            payload: { iss: issuer, sub: "user_1", aud: "api", ...claims },
          };
        },
      },
    };
    const { AuthGuard } = runGenerated(source("auth"), modules, {
      process: { env: { CLERK_SECRET_KEY: key, MCP_RESOURCE_URL: resource } },
      fetch: async (url: URL, options: RequestInit) => {
        calls.push(url.href);
        if (new Headers(options.headers).get("Authorization") !== "Bearer mock") throw new Error("Unexpected membership authorization");
        return { ok: data !== undefined, json: async () => ({ data }) };
      },
    });
    const { PermissionGuard, ENTITY_PERMISSIONS } = runGenerated(source("permission"), modules);
    const request = { headers: { authorization: "Bearer fixture" } };
    const auth = await new AuthGuard().authenticate(request);
    const allowed = await new PermissionGuard().allowed(request, ENTITY_PERMISSIONS.projects.delete);
    return { auth, calls, allowed };
  };

  test.each([
    { org_id: "org_1" }, // eslint-disable-line camelcase
    { org_id: "org_1", granted_orgs: [{ id: "org_2" }, { id: "org_1" }], aud: ["api"] }, // eslint-disable-line camelcase
  ])("verified Clerk OAuth membership satisfies admin without bypassing scope (%j)", async (claims) => {
    const result = await check([membership], "mock", claims);
    expect(result.calls).toEqual(["https://api.clerk.com/v1/organizations/org_1/memberships?user_id=user_1"]);
    expect(result.auth).toMatchObject({ organizationId: "org_1", workspaceId: "org_1", roles: [], membershipRole: "admin" });
    expect(result.allowed).toBe(true);
  });

  test("uses the exact MCP audience when Clerk session tokens have no audience", async () => {
    const result = await check([membership], "mock", { org_id: "org_1", aud: resource }, true); // eslint-disable-line camelcase
    expect(result.auth).toMatchObject({ mcp: true, organizationId: "org_1", membershipRole: "admin" });
    expect(result.calls).toHaveLength(1);
  });

  test("an exact membership grants the operation while leaving scope roles alone", async () => {
    const result = await check([membership]);
    expect(result.calls).toEqual(["https://api.clerk.com/v1/organizations/org_1/memberships?user_id=user_1"]);
    expect(result.auth).toMatchObject({ organizationId: "org_1", workspaceId: "org_1", roles: [] });
    expect(result.allowed).toBe(true);
  });

  test("unavailable membership supplies no elevated permissions", async () => {
    await expect(check()).resolves.toMatchObject({ allowed: false });
    await expect(check([])).resolves.toMatchObject({ allowed: false });
    await expect(check([{ ...membership, public_user_data: null }])).resolves.toMatchObject({ allowed: false }); // eslint-disable-line camelcase
    await expect(check([{ ...membership, organization: { id: "org_2" } }])).resolves.toMatchObject({ allowed: false });
  });

  test("no lookup without a key, without an organization, or with an explicit role", async () => {
    expect(await check([membership], "")).toMatchObject({ calls: [], allowed: false });
    expect(await check([membership], "mock", {})).toMatchObject({ calls: [], allowed: false });
    expect(await check([membership], "mock", { o: { id: "org_1", rol: "member" } })).toMatchObject({
      calls: [], allowed: false, auth: { roles: ["member"] },
    });
  });
});

const makeClerkMembership = (orgId: string, userId: string, role: string) => ({
  organization: { id: orgId },
  public_user_data: { user_id: userId }, // eslint-disable-line camelcase
  role,
});

const pythonClerkHarness = String.raw`
import asyncio
import base64
import http.client
import importlib
import importlib.abc
import json
import sys
import time
import types
from types import SimpleNamespace


def b64url(data):
    return base64.urlsafe_b64encode(json.dumps(data).encode("utf-8")).rstrip(b"=").decode("ascii")


def b64url_decode(segment):
    padded = segment + "=" * (-len(segment) % 4)
    return json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))


def make_unsigned_token(header, payload):
    return f"{b64url(header)}.{b64url(payload)}.sig"


def install_shims(missing):
    if "fastapi" in missing:
        fastapi_mod = types.ModuleType("fastapi")

        class HTTPException(Exception):
            def __init__(self, status_code, detail=None, headers=None):
                super().__init__(str(detail))
                self.status_code = status_code
                self.detail = detail
                self.headers = headers

        fastapi_mod.HTTPException = HTTPException
        fastapi_mod.Depends = lambda dep=None: dep
        fastapi_mod.Request = object
        fastapi_mod.Response = object
        fastapi_mod.status = SimpleNamespace(
            HTTP_401_UNAUTHORIZED=401,
            HTTP_403_FORBIDDEN=403,
            HTTP_405_METHOD_NOT_ALLOWED=405,
            HTTP_503_SERVICE_UNAVAILABLE=503,
        )
        sys.modules["fastapi"] = fastapi_mod

    if "pydantic" in missing:
        pydantic_mod = types.ModuleType("pydantic")
        pydantic_mod.TypeAdapter = lambda *_args, **_kwargs: None
        pydantic_mod.ValidationError = type("ValidationError", (Exception,), {})
        sys.modules["pydantic"] = pydantic_mod

    if "sqlalchemy" in missing:
        sa_mod = types.ModuleType("sqlalchemy")
        sa_mod.__path__ = []
        for name in ("String", "cast", "delete", "func", "inspect", "select", "update"):
            setattr(sa_mod, name, None)
        orm_mod = types.ModuleType("sqlalchemy.orm")
        orm_mod.aliased = None
        sys.modules["sqlalchemy"] = sa_mod
        sys.modules["sqlalchemy.orm"] = orm_mod

    if "starlette" in missing:
        starlette_mod = types.ModuleType("starlette")
        starlette_mod.__path__ = []
        concurrency_mod = types.ModuleType("starlette.concurrency")

        async def run_in_threadpool(fn, *args, **kwargs):
            return fn(*args, **kwargs)

        concurrency_mod.run_in_threadpool = run_in_threadpool
        sys.modules["starlette"] = starlette_mod
        sys.modules["starlette.concurrency"] = concurrency_mod

    if "jwt" in missing:
        jwt_mod = types.ModuleType("jwt")

        class PyJWTError(Exception):
            pass

        class PyJWKClientConnectionError(PyJWTError):
            pass

        class PyJWKClient:
            def __init__(self, uri, cache_keys=False):
                self.uri = uri
                self.cache_keys = cache_keys

            def get_signing_key_from_jwt(self, _token):
                return SimpleNamespace(key="shim-key")

        jwt_mod.PyJWTError = PyJWTError
        jwt_mod.PyJWKClientConnectionError = PyJWKClientConnectionError
        jwt_mod.PyJWKClient = PyJWKClient
        jwt_mod.get_unverified_header = make_header_decoder(PyJWTError)
        jwt_mod.decode = make_jwt_decoder(PyJWTError)
        sys.modules["jwt"] = jwt_mod


def make_header_decoder(error_cls):
    def get_unverified_header(token):
        try:
            parts = token.split(".")
            if len(parts) != 3:
                raise error_cls("Invalid token format")
            return b64url_decode(parts[0])
        except error_cls:
            raise
        except Exception as exc:
            raise error_cls(str(exc)) from exc

    return get_unverified_header


def make_jwt_decoder(error_cls):
    def decode(token, key=None, algorithms=None, issuer=None, audience=None, options=None):
        opts = options or {}
        try:
            parts = token.split(".")
            if len(parts) != 3:
                raise error_cls("Invalid token format")
            header = b64url_decode(parts[0])
            payload = b64url_decode(parts[1])
        except error_cls:
            raise
        except Exception as exc:
            raise error_cls(str(exc)) from exc

        if opts.get("verify_signature", True) is False:
            return payload

        if algorithms is not None and header.get("alg") not in algorithms:
            raise error_cls("Invalid algorithm")

        for required in opts.get("require", []):
            if required not in payload:
                raise error_cls(f"Missing required claim: {required}")

        if "exp" in payload:
            exp = payload["exp"]
            if not isinstance(exp, (int, float)) or exp <= time.time():
                raise error_cls("Token expired")

        if issuer is not None and payload.get("iss") != issuer:
            raise error_cls("Invalid issuer")

        if opts.get("verify_aud", True):
            if audience is None:
                if "aud" in payload:
                    raise error_cls("Invalid audience")
            else:
                aud_claim = payload.get("aud")
                token_auds = aud_claim if isinstance(aud_claim, list) else ([aud_claim] if aud_claim is not None else [])
                expected = list(audience) if isinstance(audience, (list, tuple, set)) else [audience]
                if not any(item in expected for item in token_auds):
                    raise error_cls("Invalid audience")

        return payload

    return decode


def main():
    cfg = json.load(sys.stdin)
    optional = ("fastapi", "jwt", "sqlalchemy", "pydantic", "starlette")
    if cfg["blockOptionalImports"]:
        class BlockOptionalImports(importlib.abc.MetaPathFinder):
            def find_spec(self, fullname, path=None, target=None):
                if fullname.split(".")[0] in optional:
                    raise ModuleNotFoundError(fullname)
                return None

        sys.meta_path.insert(0, BlockOptionalImports())

    missing = []
    for name in optional:
        try:
            importlib.import_module(name)
        except ImportError:
            missing.append(name)

    try:
        from cryptography.hazmat.primitives.asymmetric import rsa
        has_crypto = True
    except ImportError:
        rsa = None
        has_crypto = False

    if missing:
        mode = "shim"
        install_shims(missing)
    elif not has_crypto:
        mode = "jwt-no-crypto"
    else:
        mode = "real"

    jwt_mod = importlib.import_module("jwt")
    payload = dict(cfg["claims"])
    payload["iss"] = cfg["issuer"]
    payload["exp"] = int(time.time()) + 300
    header = {"alg": "RS256", "typ": cfg["headerTyp"]}

    if "jwt" not in missing and has_crypto:
        private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        public_key = private_key.public_key()
        token = jwt_mod.encode(payload, private_key, algorithm="RS256", headers={"typ": cfg["headerTyp"], "kid": "test-kid"})
        jwt_mod.PyJWKClient.get_signing_key_from_jwt = lambda self, _token: SimpleNamespace(key=public_key)
    else:
        token = make_unsigned_token(header, payload)
        jwt_mod.PyJWKClient.get_signing_key_from_jwt = lambda self, _token: SimpleNamespace(key="mock-key")
        if "jwt" not in missing:
            jwt_mod.get_unverified_header = make_header_decoder(jwt_mod.PyJWTError)
            jwt_mod.decode = make_jwt_decoder(jwt_mod.PyJWTError)

    sys.path.insert(0, cfg["tmpdir"])
    auth_mod = importlib.import_module("app.autogen.auth")
    permissions_mod = importlib.import_module("app.autogen.permissions")
    rule = permissions_mod.ENTITY_PERMISSIONS["projects"]["delete"]

    requests = []
    mock_response = cfg["mockResponse"]

    class MockResponse:
        def __init__(self, status_code, body_bytes):
            self.status = status_code
            self._body = body_bytes

        def read(self):
            return self._body

    class MockHTTPSConnection:
        def __init__(self, host, timeout=None):
            self.entry = {
                "host": host,
                "timeout": timeout,
                "method": None,
                "path": None,
                "headers": None,
                "closed": False,
            }
            requests.append(self.entry)

        def request(self, method, path, headers=None):
            self.entry["method"] = method
            self.entry["path"] = path
            self.entry["headers"] = dict(headers or {})
            if mock_response["kind"] == "os_error":
                raise OSError(mock_response.get("message", "clerk error"))

        def getresponse(self):
            body = json.dumps(mock_response["body"]).encode("utf-8")
            return MockResponse(mock_response["status"], body)

        def close(self):
            self.entry["closed"] = True

    orig_https = http.client.HTTPSConnection
    http.client.HTTPSConnection = MockHTTPSConnection
    try:
        request = SimpleNamespace(headers={"authorization": f"Bearer {token}"})
        ctx = asyncio.run(auth_mod._require_user(request))
        require_requests = list(requests)
        allowed = asyncio.run(permissions_mod._checker(ctx, None)(rule))

        direct_role = None
        direct_requests = None
        if cfg["runDirect"]:
            requests.clear()
            direct_role = auth_mod._clerk_membership_role(cfg["directUserId"], cfg["directOrgId"], cfg["clerkKey"])
            direct_requests = list(requests)
    finally:
        http.client.HTTPSConnection = orig_https

    result = {
        "mode": mode,
        "missing": missing,
        "hasCrypto": has_crypto,
        "rule": rule,
        "ctx": {
            "userId": ctx.user_id,
            "workspaceId": ctx.workspace_id,
            "organizationId": ctx.organization_id,
            "roles": ctx.roles,
            "membershipRole": ctx.membership_role,
        },
        "allowed": allowed,
        "requireRequests": require_requests,
        "directRole": direct_role,
        "directRequests": direct_requests,
    }
    print("__APSO_TEST_RESULT__" + json.dumps(result), flush=True)


main()
`;

describe("Python Clerk membership permissions", () => {
  const issuer = "https://issuer.example.com/";
  const resource = "https://api.example.test/mcp";
  const expectedRule = { permission: "project:delete", roles: ["admin"] };
  const recordedModes = new Set<string>();

  type MockResponse =
    | { kind: "json"; status: number; body: Record<string, unknown> }
    | { kind: "os_error"; message: string };

  interface ClerkCase {
    blockOptionalImports?: boolean;
    mcp?: boolean;
    env?: Record<string, string>;
    claims: Record<string, unknown>;
    mockResponse: MockResponse;
    runDirect?: boolean;
    clerkKey?: string;
  }

  interface LoggedRequest {
    host: string;
    timeout: number | null;
    method: string | null;
    path: string | null;
    headers: Record<string, string> | null;
    closed: boolean;
  }

  interface HarnessResult {
    mode: "real" | "jwt-no-crypto" | "shim";
    missing: string[];
    hasCrypto: boolean;
    rule: { permission: string; roles: string[] };
    ctx: {
      userId: string | null;
      workspaceId: string | null;
      organizationId: string | null;
      roles: string[];
      membershipRole: string | null;
    };
    allowed: boolean;
    requireRequests: LoggedRequest[];
    directRole: string | null;
    directRequests: LoggedRequest[] | null;
  }

  const clearedEnvKeys = [
    "CLERK_SECRET_KEY",
    "MCP_RESOURCE_URL",
    "AUTH_JWT_ISSUER",
    "AUTH_JWT_AUDIENCE",
    "AUTH_JWKS_URI",
    "AUTH_JWT_AUTHORIZED_PARTIES",
  ];

  const keptEnvKeys = [
    "PATH",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "PYENV_ROOT",
    "PYENV_VERSION",
    "VIRTUAL_ENV",
    "PYTHONPATH",
  ];

  const runClerkCase = async (options: ClerkCase): Promise<HarnessResult> => {
    const authConfig: AuthConfig = options.mcp ? { provider: "clerk", jwt: { issuer } } : jwt("clerk");
    const files = await generators.python.generateGuards(
      [{ ...entities[2], mcp: Boolean(options.mcp), permissions: { delete: ["admin"] } }],
      authConfig
    );
    const authPy = files.find((f) => f.path === "auth.py")?.content;
    const permissionsPy = files.find((f) => f.path === "permissions.py")?.content;
    if (!authPy || !permissionsPy) {
      throw new Error("Python generator did not emit auth.py and permissions.py");
    }

    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-py-clerk-"));
    try {
      const autogenDir = path.join(tmpdir, "app", "autogen");
      fs.mkdirSync(autogenDir, { recursive: true });
      fs.writeFileSync(path.join(tmpdir, "app", "__init__.py"), "");
      fs.writeFileSync(path.join(autogenDir, "__init__.py"), "");
      fs.writeFileSync(path.join(autogenDir, "auth.py"), authPy);
      fs.writeFileSync(path.join(autogenDir, "permissions.py"), permissionsPy);

      const env: NodeJS.ProcessEnv = { PYTHONDONTWRITEBYTECODE: "1" };
      for (const key of keptEnvKeys) {
        if (process.env[key] !== undefined) env[key] = process.env[key];
      }
      for (const key of clearedEnvKeys) delete env[key];
      Object.assign(env, options.env);

      const payload = {
        blockOptionalImports: Boolean(options.blockOptionalImports),
        tmpdir,
        issuer,
        headerTyp: "at+jwt",
        claims: options.claims,
        mockResponse: options.mockResponse,
        runDirect: Boolean(options.runDirect),
        directUserId: "user_1",
        directOrgId: "org_1",
        clerkKey: options.clerkKey ?? "mock",
      };

      const proc = spawnSync("python3", ["-c", pythonClerkHarness], {
        input: JSON.stringify(payload),
        env,
        encoding: "utf8",
      });
      if (proc.error) throw proc.error;
      if (proc.status !== 0) {
        throw new Error(`python3 exited with status ${proc.status}\nstdout:\n${proc.stdout}\nstderr:\n${proc.stderr}`);
      }

      const marker = "__APSO_TEST_RESULT__";
      const line = proc.stdout.split(/\r?\n/).find((entry) => entry.startsWith(marker));
      if (!line) {
        throw new Error(`python3 did not print ${marker}\nstdout:\n${proc.stdout}\nstderr:\n${proc.stderr}`);
      }
      const parsed = JSON.parse(line.slice(marker.length)) as HarnessResult;
      const modeKey = `${parsed.mode}:${parsed.missing.join(",")}:crypto=${parsed.hasCrypto}`;
      if (!recordedModes.has(modeKey)) {
        recordedModes.add(modeKey);
        process.stdout.write(`[python-clerk-runtime] mode=${parsed.mode} missing=[${parsed.missing.join(",")}] hasCrypto=${parsed.hasCrypto}\n`);
      }
      expect(parsed.rule).toEqual(expectedRule);
      return parsed;
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  };

  test("[444.1] allows admin delete for a roleless Clerk OAuth token with org:admin membership", async () => {
    const result = await runClerkCase({
      env: { CLERK_SECRET_KEY: "mock" },
      claims: {
        sub: "user_1",
        aud: "api",
        org_id: "org_1", // eslint-disable-line camelcase
        granted_orgs: [{ id: "org_2" }, { id: "org_1" }], // eslint-disable-line camelcase
      },
      mockResponse: { kind: "json", status: 200, body: { data: [makeClerkMembership("org_1", "user_1", "org:admin")] } },
      runDirect: true,
    });

    expect(result.requireRequests).toHaveLength(1);
    expect(result.requireRequests[0]).toMatchObject({
      host: "api.clerk.com",
      timeout: 3,
      method: "GET",
      path: "/v1/organizations/org_1/memberships?user_id=user_1",
      headers: { Authorization: "Bearer mock" },
      closed: true,
    });
    expect(result.ctx).toMatchObject({
      organizationId: "org_1",
      workspaceId: "org_1",
      roles: [],
      membershipRole: "admin",
    });
    expect(result.allowed).toBe(true);
    expect(result.directRequests).toHaveLength(1);
    expect(result.directRequests![0]).toMatchObject({ host: "api.clerk.com", closed: true });
    expect(result.directRole).toBe("admin");
  });

  test("uses import shims when optional Python packages are absent", async () => {
    const result = await runClerkCase({
      blockOptionalImports: true,
      env: { CLERK_SECRET_KEY: "mock" },
      claims: {
        sub: "user_1",
        aud: "api",
        org_id: "org_1", // eslint-disable-line camelcase
      },
      mockResponse: { kind: "json", status: 200, body: { data: [makeClerkMembership("org_1", "user_1", "org:admin")] } },
      runDirect: true,
    });

    expect(result.mode).toBe("shim");
    expect(result.missing).toEqual(["fastapi", "jwt", "sqlalchemy", "pydantic", "starlette"]);
    expect(result.ctx).toMatchObject({ organizationId: "org_1", workspaceId: "org_1", roles: [], membershipRole: "admin" });
    expect(result.allowed).toBe(true);
    expect(result.requireRequests).toHaveLength(1);
    expect(result.requireRequests[0]).toMatchObject({ host: "api.clerk.com", closed: true });
    expect(result.directRequests).toHaveLength(1);
    expect(result.directRequests![0]).toMatchObject({ host: "api.clerk.com", closed: true });
    expect(result.directRole).toBe("admin");
  });

  test("[444.2] refuses admin delete for a roleless Clerk OAuth token with org:member membership", async () => {
    const result = await runClerkCase({
      env: { CLERK_SECRET_KEY: "mock" },
      claims: {
        sub: "user_1",
        aud: "api",
        org_id: "org_1", // eslint-disable-line camelcase
      },
      mockResponse: { kind: "json", status: 200, body: { data: [makeClerkMembership("org_1", "user_1", "org:member")] } },
      runDirect: true,
    });

    expect(result.requireRequests).toHaveLength(1);
    expect(result.requireRequests[0]).toMatchObject({ host: "api.clerk.com", closed: true });
    expect(result.ctx).toMatchObject({ roles: [], membershipRole: "member" });
    expect(result.allowed).toBe(false);
    expect(result.directRequests).toHaveLength(1);
    expect(result.directRequests![0]).toMatchObject({ host: "api.clerk.com", closed: true });
    expect(result.directRole).toBe("member");
  });

  test("[444.3] refuses admin delete when CLERK_SECRET_KEY is unset or Clerk returns an error", async () => {
    const baseClaims = {
      sub: "user_1",
      aud: "api",
      org_id: "org_1", // eslint-disable-line camelcase
    };

    const unset = await runClerkCase({
      env: {},
      claims: baseClaims,
      mockResponse: { kind: "json", status: 200, body: { data: [makeClerkMembership("org_1", "user_1", "org:admin")] } },
      runDirect: false,
    });
    expect(unset.requireRequests).toEqual([]);
    expect(unset.ctx.membershipRole).toBeNull();
    expect(unset.allowed).toBe(false);

    for (const mockResponse of [
      { kind: "json" as const, status: 500, body: { errors: [] } },
      { kind: "os_error" as const, message: "clerk unavailable" },
    ]) {
      const failed = await runClerkCase({
        env: { CLERK_SECRET_KEY: "mock" },
        claims: baseClaims,
        mockResponse,
        runDirect: true,
      });
      expect(failed.requireRequests).toHaveLength(1);
      expect(failed.requireRequests[0]).toMatchObject({ host: "api.clerk.com", closed: true });
      expect(failed.ctx.membershipRole).toBeNull();
      expect(failed.allowed).toBe(false);
      expect(failed.directRequests).toHaveLength(1);
      expect(failed.directRequests![0]).toMatchObject({ host: "api.clerk.com", closed: true });
      expect(failed.directRole).toBeNull();
    }
  });

  test("[444.4] refuses membership lookup when the OAuth token audience does not match", async () => {
    const result = await runClerkCase({
      mcp: true,
      env: { CLERK_SECRET_KEY: "mock", MCP_RESOURCE_URL: resource },
      claims: {
        sub: "user_1",
        aud: "https://other.example.test/mcp",
        org_id: "org_1", // eslint-disable-line camelcase
      },
      mockResponse: { kind: "json", status: 200, body: { data: [makeClerkMembership("org_1", "user_1", "org:admin")] } },
    });

    expect(result.requireRequests).toEqual([]);
    expect(result.ctx).toMatchObject({
      workspaceId: null,
      organizationId: null,
      membershipRole: null,
    });
    expect(result.allowed).toBe(false);
  });

  test("[444.5] refuses membership lookup when granted_orgs excludes org_id", async () => {
    const result = await runClerkCase({
      env: { CLERK_SECRET_KEY: "mock" },
      claims: {
        sub: "user_1",
        aud: "api",
        org_id: "org_1", // eslint-disable-line camelcase
        granted_orgs: [{ id: "org_2" }], // eslint-disable-line camelcase
      },
      mockResponse: { kind: "json", status: 200, body: { data: [makeClerkMembership("org_1", "user_1", "org:admin")] } },
    });

    expect(result.requireRequests).toEqual([]);
    expect(result.ctx).toMatchObject({
      workspaceId: null,
      organizationId: null,
      membershipRole: null,
    });
    expect(result.allowed).toBe(false);
  });

  test("[444.6] refuses admin delete when Clerk returns mismatched org or user IDs or multiple rows", async () => {
    const cases = [
      [makeClerkMembership("org_2", "user_1", "org:admin")],
      [makeClerkMembership("org_1", "user_2", "org:admin")],
      [
        makeClerkMembership("org_1", "user_1", "org:admin"),
        makeClerkMembership("org_1", "user_1", "org:admin"),
      ],
    ];

    for (const data of cases) {
      const result = await runClerkCase({
        env: { CLERK_SECRET_KEY: "mock" },
        claims: {
          sub: "user_1",
          aud: "api",
          org_id: "org_1", // eslint-disable-line camelcase
        },
        mockResponse: { kind: "json", status: 200, body: { data } },
        runDirect: true,
      });

      expect(result.requireRequests).toHaveLength(1);
      expect(result.requireRequests[0]).toMatchObject({ host: "api.clerk.com", closed: true });
      expect(result.ctx.membershipRole).toBeNull();
      expect(result.allowed).toBe(false);
      expect(result.directRequests).toHaveLength(1);
      expect(result.directRequests![0]).toMatchObject({ host: "api.clerk.com", closed: true });
      expect(result.directRole).toBeNull();
    }
  });

  test("[444.7] skips membership lookup when the token has o.rol set to member", async () => {
    const result = await runClerkCase({
      env: { CLERK_SECRET_KEY: "mock" },
      claims: {
        sub: "user_1",
        aud: "api",
        org_id: "org_1", // eslint-disable-line camelcase
        o: { rol: "member" },
      },
      mockResponse: { kind: "json", status: 200, body: { data: [makeClerkMembership("org_1", "user_1", "org:admin")] } },
    });

    expect(result.requireRequests).toEqual([]);
    expect(result.ctx).toMatchObject({ roles: ["member"], membershipRole: null });
    expect(result.allowed).toBe(false);
  });

  test("[444.8] allows admin delete when the OAuth token audience matches MCP_RESOURCE_URL", async () => {
    const result = await runClerkCase({
      mcp: true,
      env: { CLERK_SECRET_KEY: "mock", MCP_RESOURCE_URL: resource },
      claims: {
        sub: "user_1",
        aud: resource,
        org_id: "org_1", // eslint-disable-line camelcase
      },
      mockResponse: { kind: "json", status: 200, body: { data: [makeClerkMembership("org_1", "user_1", "org:admin")] } },
    });

    expect(result.requireRequests).toHaveLength(1);
    expect(result.requireRequests[0]).toMatchObject({ host: "api.clerk.com", closed: true });
    expect(result.ctx).toMatchObject({
      organizationId: "org_1",
      workspaceId: "org_1",
      roles: [],
      membershipRole: "admin",
    });
    expect(result.allowed).toBe(true);
  });
});

// A column as TypeORM describes it, for the in-memory metadata.
const column = (propertyName: string, extra: any = {}) => ({ propertyName, type: "text", isGenerated: false, ...extra });
// The route parameters that name Visit v<n>.
const v = (id: number) => ({ id: String(id) });

const scenarioWorld = async (list: string[] = ["f1", "f2"]) => {
  const generator = generators.typescript;
  const files = await generator.generateGuards(scenarioEntities, jwt("jwt"), scenarioRelations);
  const guardSource = files.find((f) => f.path === "guards/scope.guard.ts")!.content;
  const requestExports = runGenerated(files.find((f) => f.path === "guards/request.ts")!.content, {});
  class Forbidden extends Error {}
  const guardExports = runGenerated(guardSource, {
    "@nestjs/common": { BadRequestException: Error, ConflictException: Error, ForbiddenException: Forbidden, Injectable: decorator, createParamDecorator: decorator },
    "@nestjs/core": { Reflector: class {} },
    "@nestjs/typeorm": { InjectRepository: decorator },
    typeorm: { DataSource: class {}, Repository: class {} },
    "./request": requestExports,
  });
  const interceptorSource = files.find((f) => f.path === "guards/relations.interceptor.ts")!.content;
  const interceptorExports = runGenerated(interceptorSource, {
    "@nestjs/common": { Injectable: decorator, ForbiddenException: Forbidden, SetMetadata: () => noDecoration },
    "@nestjs/core": { Reflector: class {} },
    "@apso/crud": { PARSED_CRUD_REQUEST_KEY: "parsedCrud" },
    "./scope.guard": guardExports,
    "./request": requestExports,
  });
  // The @CrudAuth options of a generated controller.
  const crudAuthOf = async (name: string) => {
    const entity = scenarioEntities.find((e) => e.name === name)!;
    const ctrlFiles = await generator.generateController({
      entity,
      relationships: scenarioRelations[name] ?? [],
      allEntities: scenarioEntities,
      apiType: "rest",
      relationshipMap: scenarioRelations,
      auth: jwt("jwt"),
    } as any);
    const source = ctrlFiles.find((f) => f.path.endsWith(".controller.ts"))!.content;
    let options: any;
    runGenerated(source, {
      "@apso/crud": new Proxy({}, {
        get(_t, key) {
          if (key === "__esModule") return false;
          if (key !== "CrudAuth") return () => noDecoration;
          return (o: any) => {
            options = o;
            return noDecoration;
          };
        },
      }),
      "../guards/scope.guard": guardExports,
    });
    return options as { filter: (req: any) => any; persist: (req: any) => any };
  };

  const rows: Record<string, any[]> = {
    Facility: [{ id: "f1", organizationId: 1 }, { id: "f2", organizationId: 1 }, { id: "f3", organizationId: 1 }],
    Visit: [
      { id: 1, title: "v1", organizationId: 1, facilityId: "f1" },
      { id: 2, title: "v2", organizationId: 1, facilityId: "f2" },
      { id: 3, title: "v3", organizationId: 1, facilityId: "f3" },
      { id: 4, title: "v4", organizationId: 2, facilityId: "f1" },
    ],
    VisitNote: [
      { id: 1, organizationId: 1, facilityId: "f1", visitId: 1 },
      { id: 3, organizationId: 1, facilityId: "f3", visitId: 1 },
    ],
    VisitComment: [{ id: 1, visitId: 1 }],
    Project: [{ id: 1, organizationId: 1 }],
  };
  const meta: Record<string, any> = {
    Facility: { name: "Facility", primaryColumns: [column("id")], relations: [], columns: [column("id"), column("organizationId", { type: "integer" })] },
    Visit: {
      name: "Visit",
      primaryColumns: [column("id", { type: "integer", isGenerated: true })],
      relations: [],
      columns: [column("id", { type: "integer", isGenerated: true }), column("organizationId", { type: "integer" }), column("facilityId")],
    },
    VisitNote: { name: "VisitNote", primaryColumns: [column("id", { isGenerated: true })], relations: [], columns: [column("facilityId")] },
    VisitComment: { name: "VisitComment", primaryColumns: [column("id", { isGenerated: true })], relations: [], columns: [] },
    Project: { name: "Project", primaryColumns: [column("id", { isGenerated: true })], relations: [], columns: [] },
  };
  for (const m of Object.values(meta)) m.findColumnWithPropertyName = (p: string) => m.columns.find((c: any) => c.propertyName === p) ?? null;
  const repo = (name: string) => ({
    metadata: meta[name],
    findOne: async ({ where }: any) => rows[name].find((r) => Object.entries(where).every(([k, v]) => String(r[k]) === String(v))) ?? null,
    find: async ({ where }: any) => rows[name].filter((r) => Object.entries(where ?? {}).every(([k, v]) => String(r[k]) === String(v))),
  });
  const guard = Object.create(guardExports.ScopeGuard.prototype);
  for (const name of Object.keys(rows)) guard[name.charAt(0).toLowerCase() + name.slice(1) + "Repository"] = repo(name);
  guard.reflector = { getAllAndOverride: () => false };
  guard.dataSource = { getMetadata: (name: string) => meta[name], getRepository: (name: string) => repo(name) };

  const caller = (extra: any = {}) => ({ auth: { workspaceId: "1", organizationId: "1", roles: [] }, facilityId: list, ...extra });
  const request = (method: string, path: string, body?: any, params: any = {}, extra: any = {}) => ({
    method,
    route: { path },
    path,
    params,
    query: {},
    body,
    ...caller(extra),
  });
  const run = async (req: any) => {
    try {
      await guard.canActivate({ getHandler: () => null, getClass: () => null, switchToHttp: () => ({ getRequest: () => req }) });
      return "allowed";
    } catch (error) {
      return error instanceof Forbidden ? 403 : (error as Error).message;
    }
  };
  const relationAccess = (req: any, join: { field: string; on?: any[] }[], root = "Visit") => {
    const interceptor = new interceptorExports.RelationAccess({ get: () => root });
    req.parsedCrud = { parsed: { join } };
    return interceptor
      .intercept({ switchToHttp: () => ({ getRequest: () => req }), getClass: () => null }, { handle: () => "loaded" })
      .then((value: any) => value, (error: any) => (error instanceof Forbidden ? 403 : error.message));
  };
  return { guard, rows, request, run, crudAuthOf, relationAccess, caller, scopeValue: guardExports.scopeValue, Forbidden };
};

describe("features/293.feature against the generated TypeScript service", () => {

  test("[293.1] a list filters facilityId to the caller's list and organizationId to the caller's tenant", async () => {
    const { crudAuthOf, caller } = await scenarioWorld();
    const { filter } = await crudAuthOf("Visit");
    expect(filter(caller())).toEqual({ organizationId: "1", facilityId: { $in: ["f1", "f2"] } });
  });

  test("[293.2] a create keeps the body's facilityId in the list and saves the caller's organizationId", async () => {
    const { request, run, crudAuthOf } = await scenarioWorld();
    const req = request("POST", "/visits", { title: "Mine", facilityId: "f2", organizationId: 2 });
    expect(await run(req)).toBe("allowed");
    expect(req.body).toMatchObject({ facilityId: "f2", organizationId: "1" });
    const { persist } = await crudAuthOf("Visit");
    expect(persist(req)).toEqual({ organizationId: "1" });
  });

  test("[293.3] a get of a row whose facilityId is outside the list is refused", async () => {
    const { request, run } = await scenarioWorld();
    expect(await run(request("GET", "/visits/:id", undefined, v(3)))).toBe(403);
  });

  test.each(["PATCH", "PUT", "DELETE"])("[293.4] %s of a row outside the list is refused", async (method) => {
    const { request, run, rows } = await scenarioWorld();
    const body = method === "DELETE" ? undefined : { title: "Taken", ...(method === "PUT" ? { facilityId: "f1" } : {}) };
    expect(await run(request(method, "/visits/:id", body, v(3)))).toBe(403);
    expect(rows.Visit[2]).toEqual({ id: 3, title: "v3", organizationId: 1, facilityId: "f3" });
  });

  test("[293.6] a create naming no facilityId is refused", async () => {
    const { request, run } = await scenarioWorld();
    expect(await run(request("POST", "/visits", { title: "None" }))).toBe(403);
    expect(await run(request("POST", "/visits", { title: "None", facilityId: undefined }))).toBe(403);
  });

  test("[293.7] a query filter or an or group is joined with the list condition, never replaced", async () => {
    const { request, run, crudAuthOf } = await scenarioWorld();
    const { filter } = await crudAuthOf("Visit");
    for (const query of [{ facilityId: "eq.f3" }, { or: "(facilityId.eq.f3,facilityId.eq.f1)" }, { facilityId: "in.(f1,f2,f3)" }]) {
      const req = { ...request("GET", "/visits"), query };
      expect(await run(req)).toBe("allowed");
      expect(filter(req)).toEqual({ organizationId: "1", facilityId: { $in: ["f1", "f2"] } });
    }
  });

  test("[293.8] an empty list matches no rows and refuses every single-row request and write", async () => {
    const { request, run, crudAuthOf } = await scenarioWorld([]);
    const { filter } = await crudAuthOf("Visit");
    expect(await run(request("GET", "/visits"))).toBe("allowed");
    expect(filter(request("GET", "/visits"))).toEqual({ organizationId: "1", facilityId: { $isnull: true, $notnull: true } });
    expect(await run(request("GET", "/visits/:id", undefined, v(1)))).toBe(403);
    expect(await run(request("POST", "/visits", { title: "Empty", facilityId: "f1" }))).toBe(403);
    expect(await run(request("PATCH", "/visits/:id", { title: "Empty" }, v(1)))).toBe(403);
    expect(await run(request("DELETE", "/visits/:id", undefined, v(1)))).toBe(403);
  });

  test("[293.9] a row in the list but in another organization is refused and not listed", async () => {
    const { request, run, crudAuthOf } = await scenarioWorld();
    expect(await run(request("GET", "/visits/:id", undefined, v(4)))).toBe(403);
    const { filter } = await crudAuthOf("Visit");
    expect(filter(request("GET", "/visits")).organizationId).toBe("1");
  });

  test("[293.10] a scopeBy field with one context value behaves as before", async () => {
    const { request, run, crudAuthOf } = await scenarioWorld();
    const plain = (method: string, body?: any) => ({ ...request(method, "/projects", body), facilityId: undefined });
    const { filter, persist } = await crudAuthOf("Project");
    expect(filter(plain("GET"))).toEqual({ organizationId: "1" });
    const create = plain("POST", { title: "Single", organizationId: 2 });
    expect(await run(create)).toBe("allowed");
    expect(create.body.organizationId).toBe("1");
    expect(persist(create)).toEqual({ organizationId: "1" });
  });

  test.each([
    ["a user of organization 1 with role support", { auth: { workspaceId: "1", organizationId: "1", roles: ["support"] } }],
    ["a service with a valid API key", { auth: { serviceId: "svc" } }],
  ])("[293.11] %s is not limited by the list", async (_caller, extra) => {
    const { request, run, crudAuthOf } = await scenarioWorld();
    const { filter } = await crudAuthOf("Visit");
    const req = request("GET", "/visits", undefined, {}, extra);
    expect(await run(req)).toBe("allowed");
    if (!(extra.auth as any).serviceId) expect(filter(req)).toEqual({});
    expect(await run(request("GET", "/visits/:id", undefined, v(3), extra))).toBe("allowed");
  });

  test("[293.12] an update moving a row to a facilityId outside the list is refused", async () => {
    const { request, run, rows } = await scenarioWorld();
    expect(await run(request("PATCH", "/visits/:id", { facilityId: "f3" }, v(1)))).toBe(403);
    expect(rows.Visit[0].facilityId).toBe("f1");
  });

  test("[293.13] an embed onto an entity scoped by the same list carries the list in its join", async () => {
    const { request, relationAccess } = await scenarioWorld();
    const join: any[] = [{ field: "visitNotes" }];
    expect(await relationAccess(request("GET", "/visits"), join)).toBe("loaded");
    expect(join[0].on).toEqual([
      { field: "organizationId", operator: "$eq", value: "1" },
      { field: "facilityId", operator: "$in", value: ["f1", "f2"] },
    ]);
  });

  test("[293.14] read, update and delete of a row in the list are allowed", async () => {
    const { request, run } = await scenarioWorld();
    expect(await run(request("GET", "/visits/:id", undefined, v(1)))).toBe("allowed");
    const keep = request("PATCH", "/visits/:id", { title: "Checked" }, v(1));
    expect(await run(keep)).toBe("allowed");
    expect(keep.body).toEqual({ title: "Checked", organizationId: "1" });
    const move = request("PATCH", "/visits/:id", { facilityId: "f2" }, v(1));
    expect(await run(move)).toBe("allowed");
    expect(move.body.facilityId).toBe("f2");
    expect(await run(request("DELETE", "/visits/:id", undefined, v(1)))).toBe("allowed");
  });

  test("[293.16] a PUT that omits facilityId is refused", async () => {
    const { request, run, rows } = await scenarioWorld();
    expect(await run(request("PUT", "/visits/:id", { title: "Replaced" }, v(1)))).toBe(403);
    expect(rows.Visit[0].facilityId).toBe("f1");
  });

  test.each([null, ["f1"], {}])("[293.17] an update with facilityId %p is refused", async (value) => {
    const { request, run } = await scenarioWorld();
    expect(await run(request("PATCH", "/visits/:id", { facilityId: value }, v(1)))).toBe(403);
  });

  test("[293.19] an embed onto an entity whose nested scope resolves to the list is refused, and so is its list", async () => {
    const { request, run, relationAccess } = await scenarioWorld();
    expect(await relationAccess(request("GET", "/visits"), [{ field: "visitComments" }])).toBe(403);
    expect(await run(request("GET", "/visitcomments"))).toBe(403);
    // With one value the nested scope still loads as before.
    expect(await relationAccess({ ...request("GET", "/visits"), facilityId: undefined }, [{ field: "visitComments" }])).toBe("loaded");
  });

  test("[293.20] a single-row create is checked on its own facilityId, whatever its bulk property holds", async () => {
    const { request, run, rows } = await scenarioWorld();
    const before = rows.Visit.length;
    expect(await run(request("POST", "/visits", { title: "Out", facilityId: "f3", bulk: [{ title: "In", facilityId: "f1" }] }))).toBe(403);
    expect(rows.Visit.length).toBe(before);
  });

  test.each([
    ["f1, f2", ["f1", "f2"], [{ field: "organizationId", operator: "$eq", value: "1" }, { field: "facilityId", operator: "$in", value: ["f1", "f2"] }]],
    ["empty", [], [
      { field: "organizationId", operator: "$eq", value: "1" },
      { field: "facilityId", operator: "$isnull", value: true },
      { field: "facilityId", operator: "$notnull", value: true },
    ]],
  ])("[293.22] an embed keeps the parent: the list condition stays in the join (list %s)", async (_name, list, on) => {
    const { request, relationAccess, crudAuthOf } = await scenarioWorld(list as string[]);
    const req = request("GET", "/visits");
    const join: any[] = [{ field: "visitNotes" }];
    expect(await relationAccess(req, join)).toBe("loaded");
    // The join's own condition limits the children; the parent is limited only by @CrudAuth.
    expect(join[0].on).toEqual(on);
    const { filter } = await crudAuthOf("Visit");
    expect(filter(req).facilityId).toEqual((list as string[]).length > 0 ? { $in: list } : { $isnull: true, $notnull: true });
  });
});

// The scope guard and the controller generated for a Site scoped by organizationId and the given field.
const typed = async (field: any, extra: Partial<Entity> = {}) => {
  const typedEntities: Entity[] = [{ name: "Site", scopeBy: ["organizationId", field.name], fields: [{ name: "organizationId", type: "integer" }, field], ...extra }];
  const files = await generators.typescript.generateGuards(typedEntities, jwt("jwt"));
  const guard = files.find((f) => f.path === "guards/scope.guard.ts")!.content;
  const ctrlFiles = await generators.typescript.generateController({ entity: typedEntities[0], relationships: [], allEntities: typedEntities, apiType: "rest", relationshipMap: {}, auth: jwt("jwt") } as any);
  const ctrl = ctrlFiles.find((f) => f.path.endsWith(".controller.ts"))!.content;
  return { guard, ctrl };
};

describe("the list value for each column type (apsoai/cli#293)", () => {
  test("scopeValue reads request, user, scope, context, then auth, in that order", async () => {
    const { scopeValue } = await scenarioWorld();
    expect(scopeValue({ facilityId: ["a"], user: { facilityId: ["b"] } }, "facilityId")).toEqual(["a"]);
    expect(scopeValue({ user: { facilityId: ["b"] }, scope: { facilityId: ["c"] } }, "facilityId")).toEqual(["b"]);
    expect(scopeValue({ scope: { facilityId: ["c"] }, context: { facilityId: ["d"] } }, "facilityId")).toEqual(["c"]);
    expect(scopeValue({ context: { facilityId: ["d"] }, auth: { facilityId: ["e"] } }, "facilityId")).toEqual(["d"]);
    expect(scopeValue({ auth: { facilityId: ["e"], workspaceId: "w" } }, "facilityId")).toEqual(["e"]);
    expect(scopeValue({ auth: { workspaceId: "w" } }, "facilityId")).toBe("w");
  });

  test("an integer column drops each element that is not a canonical integer; a decimal column fails closed", async () => {
    const { scopeValue } = await scenarioWorld();
    expect(scopeValue({ siteId: ["1", "01", 2, "2.0", " 3", "-4", "-0", "0"] }, "siteId", "integer")).toEqual(["1", "2", "-4", "0"]);
    expect(scopeValue({ siteId: ["1.5", 2] }, "siteId", "decimal")).toEqual([]);
    expect(scopeValue({ siteId: ["01"] }, "siteId", "text")).toEqual(["01"]);
    // One value is not a list: its type handling is unchanged.
    expect(scopeValue({ siteId: "01" }, "siteId", "integer")).toBe("01");
  });

  test("a UUID scope list uses the database's canonical spelling", async () => {
    const { scopeValue } = await scenarioWorld();
    const id = "aec766d9-d2ed-406c-8f22-e2ee6bd41992";
    const grants = [
      id.toUpperCase(),
      "{aec7-66d9-d2ed-406c-8f22-e2ee-6bd4-1992}",
      "aec766d9d2ed406c8f22e2ee6bd41992",
      "aec-766d9-d2ed-406c-8f22-e2ee6bd41992",
    ];
    expect(scopeValue({ siteId: grants }, "siteId", "uuid")).toEqual([id, id, id]);
    expect(scopeValue({ siteId: grants }, "siteId", "text")).toEqual(grants);
  });


  test("the guard and the controller read a decimal and an integer list-scoped column by its type", async () => {
    const decimal = await typed({ name: "rate", type: "decimal" });
    expect(decimal.guard).toMatch(/field: 'rate',\s*contextKey: 'rate',\s*direct: true,\s*kind: 'decimal',/);
    expect(decimal.ctrl).toContain("rate: scopeFilter(req, 'rate', 'decimal'),");
    const integer = await typed({ name: "siteNo", type: "integer" });
    expect(integer.ctrl).toContain("siteNo: scopeFilter(req, 'siteNo', 'integer'),");
    // A serial id has the integer column kind.
    const byId = await typed({ name: "label", type: "text" }, { scopeBy: ["organizationId", "id"] });
    expect(byId.guard).toMatch(/field: 'id',\s*contextKey: 'id',\s*direct: true,\s*kind: 'integer',\s*generated: true,/);
    const byUuid = await typed({ name: "label", type: "text" }, { scopeBy: ["organizationId", "id"], primaryKeyType: "uuid" });
    expect(byUuid.ctrl).toContain("id: scopeFilter(req, 'id', 'uuid'),");
  });

  test("a generated list-scoped column refuses every write, and still reads with $in", async () => {
    const { guard } = await typed({ name: "code", type: "text", generated: "upper(name)" });
    expect(guard).toMatch(/field: 'code',\s*contextKey: 'code',\s*direct: true,\s*kind: 'text',\s*generated: true,/);
    const exported = await compiledGuard([{ name: "Site", scopeBy: ["code"], fields: [{ name: "code", type: "text", generated: "upper(name)" }] }]);
    const scope = exported.ENTITY_SCOPES.sites;
    const g = Object.create(exported.ScopeGuard.prototype);
    g.dataSource = { getMetadata: () => ({ relations: [], findColumnWithPropertyName: () => null }) };
    for (const method of ["POST", "PUT", "PATCH"]) {
      expect(() => g.checkListScopes({ method, body: { code: "A" }, code: ["A"] }, "sites", scope, method, "/sites")).toThrow(exported.Forbidden);
    }
  });

  test("a list-scoped primary key the client chooses is checked like any other list-scoped field", async () => {
    const exported = await compiledGuard([{ name: "Site", primaryKeyType: "text", scopeBy: ["id"], fields: [{ name: "name", type: "text" }] }]);
    const scope = exported.ENTITY_SCOPES.sites;
    const g = Object.create(exported.ScopeGuard.prototype);
    g.dataSource = { getMetadata: () => ({ relations: [], findColumnWithPropertyName: () => ({ isGenerated: false }) }) };
    const check = (body: any) => () => g.checkListScopes({ method: "POST", body, id: ["s1"] }, "sites", scope, "POST", "/sites");
    expect(check({ id: "s1" })).not.toThrow();
    expect(check({ id: "s2" })).toThrow(exported.Forbidden);
  });

  test("[414.4] a tenant table is scoped by the caller's tenant, and a user table by the caller's own id", async () => {
    const name = [{ name: "name", type: "text" as const }];
    const exported = await compiledGuard([
      { name: "Clinic", primaryKeyType: "text", scopeBy: "id", scopeOptions: { idIs: "tenant" }, fields: name },
      { name: "User", primaryKeyType: "text", scopeBy: "id", scopeOptions: { idIs: "user" }, fields: name },
    ]);
    // As AuthGuard leaves the request.
    const auth = { userId: "user_1", workspaceId: "org_a", organizationId: "org_a" };
    const request = (extra: any = {}) => ({ user: { id: "user_1", ...auth }, auth, organizationId: "org_a", workspaceId: "org_a", ...extra });
    const rows = [{ id: "org_a" }, { id: "org_b" }, { id: "user_1" }, { id: "user_2" }];
    const guard = Object.create(exported.ScopeGuard.prototype);
    Object.assign(guard, { clinicRepository: memoryRepo(rows), userRepository: memoryRepo(rows) });
    for (const [route, own] of [["clinics", "org_a"], ["users", "user_1"]]) {
      const scope = exported.ENTITY_SCOPES[route];
      for (const { id } of rows)
        expect([route, id, await guard.verifyResourceAccess(route, { id }, request(), scope)]).toEqual([route, id, id === own]);
      const create = request({ body: { id: "org_b", name: "North" } });
      guard.injectScopeValues(create, scope);
      expect((create as any).body.id).toBe(own);
    }
    // A request id is not the tenant.
    const { contextKey } = exported.ENTITY_SCOPES.clinics.scopes[0];
    expect(exported.scopeValue(request({ id: "org_b" }), contextKey, "text")).toBe("org_a");
  });

  test("a uuid primary key with primaryKeyDefault null is chosen by the client, so a list-scoped write is checked, not refused", async () => {
    const exported = await compiledGuard([{ name: "Site", primaryKeyType: "uuid", primaryKeyDefault: null, scopeBy: ["id"], fields: [{ name: "name", type: "text" }] }]);
    const scope = exported.ENTITY_SCOPES.sites;
    expect(scope.scopes.find((s: any) => s.field === "id").generated).toBeFalsy();
    expect(scope.scopes.find((s: any) => s.field === "id").kind).toBe("uuid");
    const g = Object.create(exported.ScopeGuard.prototype);
    g.dataSource = { getMetadata: () => ({ relations: [], findColumnWithPropertyName: () => ({ isGenerated: false }) }) };
    const allowed = "aec766d9-d2ed-406c-8f22-e2ee6bd41992";
    g.siteRepository = {
      metadata: { findColumnWithPropertyName: () => ({ type: "uuid" }) },
      findOne: async () => ({ id: allowed }),
    };
    expect(await g.verifyResourceAccess("sites", { id: allowed }, { id: [allowed.toUpperCase()] }, scope)).toBe(true);
    for (const method of ["POST", "PUT", "PATCH"]) {
      const check = (id: string) => () => g.checkListScopes({ method, body: { id }, id: [allowed.toUpperCase()] }, "sites", scope, method, "/sites");
      expect(check(allowed)).not.toThrow();
      expect(check(allowed.toUpperCase())).not.toThrow();
      expect(check("22222222-2222-4222-8222-222222222222")).toThrow(exported.Forbidden);
    }
    // A uuid key the database generates stays refused.
    for (const primaryKeyDefault of [undefined, "uuid_generate_v4()"]) {
      const generated = await compiledGuard([{ name: "Site", primaryKeyType: "uuid", primaryKeyDefault, scopeBy: ["id"], fields: [{ name: "name", type: "text" }] }]);
      expect(generated.ENTITY_SCOPES.sites.scopes.find((s: any) => s.field === "id").generated).toBe(true);
    }
  });

  test("a relation object that sets the list-scoped join column is checked as that column", async () => {
    const world = await scenarioWorld();
    const facilityRelation = {
      propertyName: "facility",
      isManyToOne: true,
      joinColumns: [{ propertyName: "facilityId", referencedColumn: { propertyName: "id" }, isVirtual: false }],
      inverseEntityMetadata: world.guard.dataSource.getMetadata("Facility"),
    };
    const meta = world.guard.dataSource.getMetadata("Visit");
    meta.relations = [facilityRelation];
    const outside = world.request("POST", "/visits", { title: "x", facility: { id: "f3" } });
    expect(await world.run(outside)).toBe(403);
    const inside = world.request("POST", "/visits", { title: "x", facility: { id: "f2" } });
    expect(await world.run(inside)).toBe("allowed");
    expect(inside.body.facilityId).toBe("f2");
  });

  test("a bulk create reads key columns only from its rows, never from the envelope", async () => {
    const world = await scenarioWorld();
    const items = world.guard.writeRows({ bulk: [{ id: 1 }], id: 9 }, true);
    expect(items).toEqual([{ id: 1 }]);
    expect(world.guard.writeRows({ id: 9, bulk: [{ id: 1 }] }, false)[0]).toEqual({ id: 9, bulk: [{ id: 1 }] });
  });

  test("a service with permissions and no scopeBy generates RelationAccess without the scope guard", async () => {
    const permitted: Entity[] = [
      { name: "Organization", fields: [{ name: "name", type: "text" }] },
      { name: "Invoice", fields: [{ name: "total", type: "integer" }], permissions: { read: ["member"] } } as any,
    ];
    const files = await generators.typescript.generateGuards(permitted, jwt("jwt"), { Organization: [{ name: "Invoice", type: "OneToMany" }], Invoice: [{ name: "Organization", type: "ManyToOne" }] } as any);
    expect(files.some((f) => f.path === "guards/scope.guard.ts")).toBe(false);
    const interceptor = files.find((f) => f.path === "guards/relations.interceptor.ts")!.content;
    expect(interceptor).not.toContain("./scope.guard");
    const ts = require("typescript");
    const out = ts.transpileModule(interceptor, { reportDiagnostics: true, compilerOptions: { experimentalDecorators: true } });
    expect(out.diagnostics).toEqual([]);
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

describe("single-provider service configuration", () => {
  const a: AuthConfig = { provider: "jwt", jwt: { issuer: "https://staff.example.com" }, claims: { workspaceId: "org" } };
  const b: AuthConfig = { provider: "auth0", jwt: { issuer: "https://customers.example.com/", audience: "api" }, claims: { workspaceId: "tenant.id" } };

  test("a single object and a one-item list are the same thing", () => {
    expect(authProviders(a)).toEqual([a]);
    expect(authProviders([a])).toEqual([a]);
    expect(authProviders()).toEqual([]);
  });

  test("refuses an empty list or more than one provider", () => {
    expect(() => authProviders([])).toThrow(/empty list/);
    expect(() => authProviders([a, b])).toThrow(/only one sign-in provider/);
  });

  test.each(["typescript", "python", "go"] as const)(
    "%s accepts one provider and rejects two",
    async (language) => {
      expect(await generators[language].generateGuards(entities, [a])).toEqual(
        await generators[language].generateGuards(entities, a)
      );
      await expect(
        generators[language].generateGuards(entities, [a, b])
      ).rejects.toThrow(/only one sign-in provider/);
    }
  );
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
    const [warning, ...rest] = tenantClaimWarnings(many, [plain]);
    expect(rest).toEqual([]);
    expect(warning).toContain("but Invoice, Customer and 3 more are tenant-scoped");
    expect(warning).toContain("Set auth.claims.organizationId");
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
