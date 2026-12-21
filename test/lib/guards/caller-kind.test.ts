/* eslint-disable unicorn/no-await-expression-member, @typescript-eslint/no-empty-function -- the guards run against stubs of nest and typeorm */
/* eslint-disable no-await-in-loop, unicorn/consistent-function-scoping -- each language is checked in turn */
/**
 * apsoai/cli#206: every authenticated request has one caller kind, user or
 * service, read by tenant scope, permissions and relation loading; the "no
 * tenant" 403 names the claim; a service caller names the tenant on create.
 *
 * The TypeScript guards are run here: each generated file is transpiled and
 * loaded with its framework imports stubbed, and called the way Nest calls
 * it. Python and Go are checked in their generated source; the same
 * scenarios run over HTTP in every language in scripts/auth-smoke.mjs (cases
 * labelled [R4], [R9] and [R13]).
 */
import { describe, expect, test } from "@jest/globals";
import { execFileSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as ts from "typescript";
import { GoGenerator } from "../../../src/lib/generators/go";
import { PythonGenerator } from "../../../src/lib/generators/python";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";
import { AuthConfig, Entity, GeneratorConfig, TargetLanguage } from "../../../src/lib/types";
import { parseRelationships } from "../../../src/lib/utils/relationships";

const entities: Entity[] = [
  { name: "Organization", fields: [{ name: "name", type: "text" }] },
  { name: "Project", scopeBy: "organizationId", fields: [{ name: "title", type: "text" }] },
  {
    name: "Note",
    scopeBy: "orgId",
    fields: [
      { name: "body", type: "text" },
      { name: "orgId", type: "integer", nullable: true },
    ],
  },
  { name: "Task", scopeBy: "project.organizationId", fields: [{ name: "title", type: "text" }] },
];
const relationshipMap = parseRelationships([
  { from: "Project", to: "Organization", type: "ManyToOne", bi_directional: false },
  { from: "Task", to: "Project", type: "ManyToOne", bi_directional: false },
]);
const ORG_CLAIM = "https://apso.test/org_id";
const auth: AuthConfig = {
  provider: "jwt",
  jwt: { issuer: "https://issuer.example.com/", audience: "api" },
  claims: { organizationId: ORG_CLAIM },
} as AuthConfig;

const config = (language: TargetLanguage): GeneratorConfig => ({
  rootFolder: "/tmp/caller-kind-test",
  entities,
  relationshipMap,
  apiType: "rest",
  language,
});
// Each constructor points Eta at its language's templates, so build at the point of use.
const generator = (language: TargetLanguage) =>
  language === "typescript"
    ? new TypeScriptGenerator(config(language))
    : language === "go"
      ? new GoGenerator(config(language))
      : new PythonGenerator(config(language));

const guardFiles = async (language: TargetLanguage) => generator(language).generateGuards(entities, auth, relationshipMap);
const fileOf = (files: { path: string; content: string }[], name: string) => {
  const found = files.find((f) => f.path === name);
  if (!found) throw new Error(`no ${name} in ${files.map((f) => f.path).join(", ")}`);
  return found.content;
};
const serviceOf = async (language: TargetLanguage, name: string) => {
  const entity = entities.find((e) => e.name === name)!;
  const options = { entity, relationships: relationshipMap[name] ?? [], allEntities: entities, apiType: "rest", relationshipMap, auth } as any;
  return (await generator(language).generateService(options))[0].content;
};
const schemaOf = async (name: string) => {
  const entity = entities.find((e) => e.name === name)!;
  const options = { entity, relationships: relationshipMap[name] ?? [], allEntities: entities, apiType: "rest", auth } as any;
  return (await new PythonGenerator(config("python")).generateDto(options))[0].content;
};
let python = true;
try {
  execFileSync("python3", ["-c", "import pydantic, sqlalchemy"], { stdio: "ignore" });
} catch {
  python = false;
}
/** Runs a Python snippet against a generated schema module, loaded as `schema`. */
const runSchema = (source: string, check: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-schema-"));
  fs.writeFileSync(path.join(dir, "schema.py"), source);
  return execFileSync("python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(dir)}); import schema\n${check}`]).toString().trim();
};
const controllerOf = async (language: TargetLanguage, name: string) => {
  const entity = entities.find((e) => e.name === name)!;
  const options = { entity, relationships: relationshipMap[name] ?? [], allEntities: entities, apiType: "rest", relationshipMap, auth } as any;
  return (await generator(language).generateController(options))[0].content;
};

// ---------- loading a generated TypeScript guard ----------

class HttpError extends Error {
  constructor(public status: number, body: unknown) {
    super(typeof body === "string" ? body : String((body as any)?.message));
  }
}
const httpError = (status: number) =>
  class extends HttpError {
    constructor(body?: unknown) {
      super(status, body);
    }
  };
const decorator = () => () => {};
const nest = {
  Injectable: decorator,
  SetMetadata: decorator,
  BadRequestException: httpError(400),
  UnauthorizedException: httpError(401),
  ForbiddenException: httpError(403),
  ConflictException: httpError(409),
};
// The parts of jose the guards call, set per test.
const jose: Record<string, any> = {
  createRemoteJWKSet: () => () => {},
  decodeJwt: (token: string) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()),
  jwtVerify: async () => {
    throw new Error("not set");
  },
};

function load(code: string, modules: Record<string, unknown> = {}): any {
  const js = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true },
  }).outputText;
  const known: Record<string, unknown> = {
    "@nestjs/common": nest,
    "@nestjs/core": { Reflector: class {} },
    "@nestjs/typeorm": { InjectRepository: decorator },
    typeorm: { DataSource: class {}, Repository: class {}, In: () => {}, IsNull: () => {} },
    jose: new Proxy(jose, { get: (target, key: string) => (...args: unknown[]) => target[key](...args) }),
    crypto,
    ...modules,
  };
  const module = { exports: {} as any };
  const require = (name: string) => known[name] ?? new Proxy({}, { get: () => class {} });
  // eslint-disable-next-line no-new-func
  new Function("require", "module", "exports", js)(require, module, module.exports);
  return module.exports;
}

const reflector = { getAllAndOverride: () => {}, get: () => {} };
const contextOf = (request: any) => ({
  switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({ setHeader: () => {} }) }),
  getHandler: () => ({}),
  getClass: () => ({}),
});
/** The status a guard answers with: 200 when it lets the request through. */
async function statusOf(guard: { canActivate: (c: any) => Promise<boolean> }, request: any): Promise<{ status: number; message?: string }> {
  try {
    await guard.canActivate(contextOf(request));
    return { status: 200 };
  } catch (error) {
    if (error instanceof HttpError) return { status: error.status, message: error.message };
    throw error;
  }
}

const SERVICE = { kind: "service", serviceId: "k1", roles: [], permissions: [] };
const request = (method: string, route: string, body?: unknown, auth: unknown = SERVICE) => ({
  method,
  route: { path: route },
  path: route,
  params: Object.fromEntries([...route.matchAll(/:(\w+)/g)].map((m) => [m[1], "1"])),
  headers: {},
  body,
  auth,
});

const tsGuards = async () => {
  const files = await guardFiles("typescript");
  const authGuard = load(fileOf(files, "guards/auth.guard.ts"));
  const scope = load(fileOf(files, "guards/scope.guard.ts"), { "./auth.guard": authGuard });
  return { files, authGuard, scope: new scope.ScopeGuard(reflector) };
};

const token = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

/** An ApiKeyGuard built with this environment; the user check records a user caller. */
async function keyGuard(env: Record<string, string>) {
  const files = await guardFiles("typescript");
  const saved = { ...process.env };
  for (const name of ["APSO_API_KEY", "APSO_SERVICE_TOKEN_JWKS_URL", "APSO_SERVICE_TOKEN_ISSUER", "APSO_SERVICE_ID"]) delete process.env[name];
  Object.assign(process.env, env);
  try {
    const { ApiKeyGuard } = load(fileOf(files, "guards/key.guard.ts"), { "./auth.guard": { IS_PUBLIC_KEY: "isPublic" } });
    const users: unknown[] = [];
    const authGuard = {
      canActivate: async (context: any) => {
        const req = context.switchToHttp().getRequest();
        users.push(req);
        req.auth = { kind: "user", userId: "u1", workspaceId: "1", roles: [], claims: {} };
        return true;
      },
    };
    const log = console.log;
    console.log = () => {};
    try {
      return { guard: new ApiKeyGuard(reflector, authGuard), users };
    } finally {
      console.log = log;
    }
  } finally {
    process.env = saved;
  }
}

// ---------- the scenarios ----------

describe("caller kind (R4)", () => {
  test("[206.1] a user token makes a user caller, which the scope guard keeps to its tenant", async () => {
    const { authGuard, scope } = await tsGuards();
    jose.jwtVerify = async () => ({ payload: { iss: "https://issuer.example.com/", sub: "u1", [ORG_CLAIM]: "1" } });
    const req: any = { headers: { authorization: `Bearer ${token({ iss: "https://issuer.example.com/" })}` } };
    const caller = await new authGuard.AuthGuard(reflector).authenticate(req);
    expect(caller).toMatchObject({ kind: "user", workspaceId: "1", tenantClaims: [ORG_CLAIM] });
    expect(caller.serviceId).toBeUndefined();
    // A user is not let through as a service caller: its create gets the caller's tenant.
    const create = request("POST", "/Projects", { title: "Roadmap", organizationId: 2 }, caller);
    const dataSource = { getMetadata: () => ({ relations: [], primaryColumns: [] }) };
    const guard = new (load(fileOf((await tsGuards()).files, "guards/scope.guard.ts"), { "./auth.guard": authGuard }).ScopeGuard)(reflector, undefined, undefined, undefined, dataSource);
    expect(await statusOf(guard, create)).toEqual({ status: 200 });
    expect(create.body).toMatchObject({ organizationId: "1" });
    expect(scope).toBeDefined();
    // Python and Go set the kind on the bearer token path the same way.
    expect(fileOf(await guardFiles("python"), "auth.py")).toContain('ctx = AuthContext(\n        kind="user",');
    expect(fileOf(await guardFiles("go"), "middleware/auth.go")).toContain('Kind:           "user",');
  });

  test("[206.2] an API key makes a service caller, which skips the tenant scope", async () => {
    const { guard } = await keyGuard({ APSO_API_KEY: "secret" });
    const req: any = request("GET", "/Projects");
    req.auth = undefined;
    req.headers = { "x-api-key": "secret" };
    expect(await statusOf(guard, req)).toEqual({ status: 200 });
    expect(req.auth).toMatchObject({ kind: "service", serviceId: expect.any(String) });
    const { scope } = await tsGuards();
    expect(await statusOf(scope, request("GET", "/Projects"))).toEqual({ status: 200 });
    // The controller's tenant filter is skipped on the kind.
    expect(await controllerOf("typescript", "Project")).toContain("if (req.auth?.kind === 'service') return true;");
    expect(fileOf(await guardFiles("python"), "auth.py")).toContain('return AuthContext(kind="service", service_id=key_id)');
    expect(fileOf(await guardFiles("go"), "middleware/auth.go")).toContain('return &AuthContext{Kind: "service", ServiceID: id, Roles: []string{}}, false');
  });

  test("[206.3] a request with an API key and a user token is one service caller, logged as a service", async () => {
    const { guard, users } = await keyGuard({ APSO_API_KEY: "secret" });
    const req: any = request("GET", "/Projects");
    req.auth = undefined;
    req.headers = { "x-api-key": "secret", authorization: "Bearer user-token" };
    expect(await statusOf(guard, req)).toEqual({ status: 200 });
    expect(users).toHaveLength(0);
    expect(req.auth.kind).toBe("service");
    expect(req.apso.caller.type).toBe("service");
    expect(req.apso.caller.userId).toBeUndefined();
    // Python and Go try the key before the user token too.
    const py = fileOf(await guardFiles("python"), "auth.py");
    expect(py.indexOf("ctx = await _service_caller(request)")).toBeLessThan(py.indexOf("ctx = await _require_user(request)"));
    const go = fileOf(await guardFiles("go"), "middleware/auth.go");
    expect(go.indexOf("caller, refused := source.serviceCaller(c)")).toBeLessThan(go.indexOf("userAuth(c, false)"));
  });

  test("[206.4] a kind or serviceId claim in a user token does not make the caller a service", async () => {
    const { authGuard, scope } = await tsGuards();
    jose.jwtVerify = async () => ({
      payload: { iss: "https://issuer.example.com/", sub: "u1", [ORG_CLAIM]: "1", kind: "service", serviceId: "abc" },
    });
    const req: any = { headers: { authorization: `Bearer ${token({ iss: "https://issuer.example.com/" })}` } };
    const caller = await new authGuard.AuthGuard(reflector).authenticate(req);
    expect(caller.kind).toBe("user");
    expect(caller.serviceId).toBeUndefined();
    // It stays in its tenant: a create naming another tenant is stored under its own.
    const dataSource = { getMetadata: () => ({ relations: [], primaryColumns: [] }) };
    const guard = new (load(fileOf((await tsGuards()).files, "guards/scope.guard.ts"), { "./auth.guard": authGuard }).ScopeGuard)(reflector, undefined, undefined, undefined, dataSource);
    const create = request("POST", "/Projects", { title: "Roadmap", organizationId: 2 }, caller);
    expect(await statusOf(guard, create)).toEqual({ status: 200 });
    expect(create.body).toMatchObject({ organizationId: "1" });
    expect(scope).toBeDefined();
    // No generated guard bypasses scope on a service id any more.
    const all = [
      ...(await guardFiles("typescript")).map((f) => f.content),
      await controllerOf("typescript", "Project"),
      ...(await guardFiles("python")).map((f) => f.content),
      await serviceOf("python", "Project"),
      ...(await guardFiles("go")).map((f) => f.content),
      await serviceOf("go", "Project"),
    ].join("\n");
    expect(all).not.toMatch(/auth\?\.serviceId\)|\.service_id:|\.service_id\)|ServiceID != ""|ServiceID == ""/);
    // Go keeps the bare text as the sentinel the claim text wraps.
    expect(all).not.toMatch(/(?<!errors\.New\()["']No tenant in the auth context["']/);
  });

  test("[206.13] a gateway service token whose sub names an Apso user is a service caller", async () => {
    jose.jwtVerify = async () => ({ payload: { sub: "user:42" } });
    const { guard } = await keyGuard({
      APSO_SERVICE_TOKEN_JWKS_URL: "https://gateway.example.com/jwks",
      APSO_SERVICE_TOKEN_ISSUER: "https://gateway.example.com/",
      APSO_SERVICE_ID: "svc",
    });
    const req: any = request("GET", "/Projects");
    req.auth = undefined;
    req.headers = { "x-apso-service-token": "gateway-token" };
    expect(await statusOf(guard, req)).toEqual({ status: 200 });
    expect(req.auth).toMatchObject({ kind: "service", serviceId: "user:42" });
    const { scope } = await tsGuards();
    expect(await statusOf(scope, { ...request("GET", "/Projects"), auth: req.auth })).toEqual({ status: 200 });
  });

  test("[206.17] a public route carries no caller and stays open", async () => {
    const { guard, users } = await keyGuard({ APSO_API_KEY: "secret" });
    const req: any = request("GET", "/health");
    req.auth = undefined;
    expect(await statusOf(guard, req)).toEqual({ status: 200 });
    expect(req.auth).toBeUndefined();
    expect(users).toHaveLength(0);
  });
});

describe("the no-tenant 403 names the claim (R9)", () => {
  test("[206.5] it names the claim the provider maps the tenant to, on list and create", async () => {
    const { authGuard, scope } = await tsGuards();
    const caller = { kind: "user", userId: "u1", roles: [], provider: "jwt", tenantClaims: [ORG_CLAIM] };
    const message = `No tenant in the auth context: the token has no "${ORG_CLAIM}" claim`;
    expect(await statusOf(scope, request("GET", "/Projects", undefined, caller))).toEqual({ status: 403, message });
    const dataSource = { getMetadata: () => ({ relations: [], primaryColumns: [] }) };
    const guard = new (load(fileOf((await tsGuards()).files, "guards/scope.guard.ts"), { "./auth.guard": authGuard }).ScopeGuard)(reflector, undefined, undefined, undefined, dataSource);
    expect(await statusOf(guard, request("POST", "/Projects", { title: "Roadmap" }, caller))).toEqual({ status: 403, message });
    // The relation check and Python and Go build the same message from the caller.
    const files = await guardFiles("typescript");
    expect(fileOf(files, "guards/relations.interceptor.ts")).toContain("throw noTenant(request.auth);");
    const py = fileOf(await guardFiles("python"), "auth.py");
    expect(py).toContain('why = "the token has no " + " or ".join(f\'"{c}"\' for c in claims) + " claim"');
    expect(py).toContain("tenant_claims=list(dict.fromkeys(");
    expect(await serviceOf("python", "Project")).toContain("raise no_tenant(a)");
    const go = await serviceOf("go", "Project");
    expect(go).toContain("return nil, nil, noTenant(a)");
    expect(fileOf(await guardFiles("go"), "services/scope.go")).toContain('return fmt.Errorf("%w: the token has no %s claim", ErrForbidden, strings.Join(quoted, " or "))');
    // The R27 generate warning still quotes the start of the message.
    expect(fs.readFileSync(path.join(__dirname, "../../../src/lib/guards.ts"), "utf8")).toContain('403 "No tenant in the auth context"');
  });

  test("[206.6] with two issuers, it names the claim of the issuer that signed the token", async () => {
    const { authGuard } = await tsGuards();
    const message = authGuard.noTenant({ kind: "user", provider: "auth0", tenantClaims: ["tenant_id"] }).message;
    expect(message).toBe('No tenant in the auth context: the token has no "tenant_id" claim');
    expect(message).not.toContain("org");
    // Each provider's own claim names fill the list (CLAIMS is the signing provider's).
    expect(fileOf(await guardFiles("typescript"), "guards/auth.guard.ts")).toContain(
      "tenantClaims: [...new Set([CLAIMS.workspaceId, CLAIMS.organizationId].filter((c): c is string => Boolean(c)))],"
    );
    expect(authGuard.noTenant({ provider: "jwt", tenantClaims: ["ws", "org"] }).message).toBe(
      'No tenant in the auth context: the token has no "ws" or "org" claim'
    );
  });

  test("[206.7] a provider that maps no tenant claim gets a 403 that says so", async () => {
    const { authGuard, scope } = await tsGuards();
    const caller = { kind: "user", userId: "u1", roles: [], provider: "jwt", tenantClaims: [] };
    expect(await statusOf(scope, request("GET", "/Projects", undefined, caller))).toEqual({
      status: 403,
      message: 'No tenant in the auth context: auth provider "jwt" maps no tenant claim',
    });
    expect(authGuard.noTenant(caller).message).toBe('No tenant in the auth context: auth provider "jwt" maps no tenant claim');
  });
});

describe("a service caller names the tenant on create (R13)", () => {
  test("[206.8] a service caller's create that names a tenant passes with that tenant", async () => {
    const { scope } = await tsGuards();
    const req = request("POST", "/Projects", { title: "Roadmap", organizationId: 2 });
    expect(await statusOf(scope, req)).toEqual({ status: 200 });
    expect(req.body).toEqual({ title: "Roadmap", organizationId: 2 });
  });

  test("[206.9] a service caller's create with no tenant field is refused", async () => {
    const { scope } = await tsGuards();
    expect(await statusOf(scope, request("POST", "/Projects", { title: "Roadmap" }))).toEqual({
      status: 400,
      message: "organizationId is required: a service caller names the tenant on create",
    });
    // Python checks before it adds the row; Go before it saves.
    const py = await serviceOf("python", "Project");
    expect(py.indexOf("self._require_tenant([payload], create=True)")).toBeLessThan(py.indexOf("self.db.add(item)"));
    expect(py).toContain('detail=f"{field} is required: a service caller names the tenant on create"');
    const go = await serviceOf("go", "Project");
    expect(go).toContain('if err := requireTenant(ctx, &item, [2]string{"organizationId", "OrganizationID"}); err != nil {');
    expect(go.indexOf("requireTenant(ctx, &item")).toBeLessThan(go.indexOf("Create(&item)"));
    expect(fileOf(await guardFiles("go"), "handlers/scope.go")).toContain("if errors.Is(err, services.ErrTenantRequired) {\n\t\tc.JSON(http.StatusBadRequest");
  });

  test("[206.10] a service caller's bulk create with one row missing the tenant is refused before any write", async () => {
    const { scope } = await tsGuards();
    const bulk = { bulk: [{ title: "A", organizationId: 1 }, { title: "B" }] };
    expect(await statusOf(scope, request("POST", "/Projects/bulk", bulk))).toMatchObject({ status: 400 });
    expect(await statusOf(scope, request("POST", "/Projects/bulk", { bulk: [{ title: "A", organizationId: 1 }] }))).toEqual({ status: 200 });
    const py = await serviceOf("python", "Project");
    expect(py.indexOf("self._require_tenant(payloads, create=True)")).toBeLessThan(py.indexOf("self.db.add_all(items)"));
  });

  test("[206.11] a nullable tenant field is still required from a service caller", async () => {
    const { scope } = await tsGuards();
    expect(await statusOf(scope, request("POST", "/Notes", { body: "hello" }))).toEqual({
      status: 400,
      message: "orgId is required: a service caller names the tenant on create",
    });
    expect(await serviceOf("python", "Note")).toContain('fields = ["orgId"] if service else []');
    expect(await serviceOf("go", "Note")).toContain('[2]string{"orgId", "OrgId"}');
  });

  test("[206.14] a service caller's create with a null or empty tenant is refused", async () => {
    const { scope } = await tsGuards();
    expect(await statusOf(scope, request("POST", "/Projects", { title: "Roadmap", organizationId: null }))).toMatchObject({ status: 400 });
    expect(await statusOf(scope, request("POST", "/Notes", { body: "hello", orgId: "" }))).toMatchObject({ status: 400 });
    expect(await serviceOf("python", "Note")).toContain('if (field in row and row[field] in (None, "")) or (create and field not in row):');
    // Python: "" for a non-string tenant field reaches the service as null (400), not a 422 for the type.
    const note = await schemaOf("Note");
    expect(note).toContain('if k in ["orgId"] and v == ""');
    expect(await schemaOf("Project")).toContain('if k in ["organizationId"] and v == ""');
    if (python) {
      expect(runSchema(note, 'for m in (schema.NoteCreate, schema.NoteReplace, schema.NoteUpdate):\n    n = m(body="hello", orgId="")\n    print(n.orgId, "orgId" in n.model_fields_set)')).toBe(
        "None True\nNone True\nNone True"
      );
    }
  });

  test("[206.15] a service caller cannot clear the tenant of a stored row", async () => {
    const { scope } = await tsGuards();
    expect(await statusOf(scope, request("PATCH", "/Notes/:id", { orgId: null }))).toMatchObject({ status: 400 });
    expect(await statusOf(scope, request("PUT", "/Notes/:id", { body: "x", orgId: "" }))).toMatchObject({ status: 400 });
    // An update that leaves the tenant out, or moves the row to another tenant, is the service caller's to make.
    expect(await statusOf(scope, request("PATCH", "/Notes/:id", { body: "x" }))).toEqual({ status: 200 });
    expect(await statusOf(scope, request("PATCH", "/Notes/:id", { orgId: 2 }))).toEqual({ status: 200 });
    // A custom route is not checked.
    expect(await statusOf(scope, request("POST", "/Notes/:id/archive", {}))).toEqual({ status: 200 });
    const py = await serviceOf("python", "Note");
    expect(py).toContain("self._require_tenant([update_data], create=False)");
    expect(py).toContain("self._require_tenant([replace_data], create=False)");
    const handler = (await controllerOf("go", "Note"));
    expect(handler).toContain('if clearsTenant(c, "orgId") {');
    // Go binds JSON keys without regard to case, so the check matches them the same way.
    expect(fileOf(await guardFiles("go"), "handlers/scope.go")).toContain("if !strings.EqualFold(key, field) {");
  });

  test("[206.16] a service caller's create through a parent scope must name the parent", async () => {
    const { scope } = await tsGuards();
    expect(await statusOf(scope, request("POST", "/Tasks", { title: "Write spec" }))).toEqual({
      status: 400,
      message: "projectId is required: a service caller names the tenant on create",
    });
    expect(await statusOf(scope, request("POST", "/Tasks", { title: "Write spec", projectId: 3 }))).toEqual({ status: 200 });
    // The parent's key comes from the body for every caller, so Python holds a user caller to it too.
    expect(await serviceOf("python", "Task")).toContain('fields = ["projectId"] if service else ["projectId"]');
    expect(await serviceOf("python", "Note")).toContain('fields = ["orgId"] if service else []');
    expect(await serviceOf("go", "Task")).toContain('[2]string{"projectId", "ProjectID"}');
    // Go checks the raw body before binding, so a missing, null or "" parent key gets the same 400 and not a binding error.
    expect(await controllerOf("go", "Task")).toContain('if omitsTenant(c, "projectId") {');
    expect(await controllerOf("go", "Note")).toContain('if omitsTenant(c, "orgId") {');
    const goScope = fileOf(await guardFiles("go"), "handlers/scope.go");
    expect(goScope).toContain("func omitsTenant(c *gin.Context, fields ...string) bool {");
    expect(goScope).toContain("return scopeError(c, services.TenantRequired(field))");
  });
});

describe("the access rule list", () => {
  test("[206.12] R4 is enforced in every language, has a case and a removal", () => {
    const root = path.join(__dirname, "../../..");
    const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
    const r4 = JSON.parse(read("src/lib/access/rules.json")).rules.find((r: any) => r.id === "R4");
    expect(r4.status).toEqual({ typescript: "enforced", python: "enforced", go: "enforced" });
    expect(r4.issue).toBeUndefined();
    expect(read("src/lib/access/cases.ts") + read("scripts/auth-smoke.mjs")).toMatch(/["'`]\[R4]/);
    const mutations = read("scripts/access-mutations.mjs");
    const entry = (id: string) => mutations.slice(mutations.indexOf(`id: "${id}"`), mutations.indexOf("\n  },", mutations.indexOf(`id: "${id}"`)));
    expect(entry("service-kind")).toContain('rules: ["R4"]');
    expect(entry("service-kind")).toContain('kind: "user"');
    expect(entry("user-kind")).toContain('rules: ["R4"]');
    expect(entry("user-kind")).toContain('kind: "service"');
    expect(entry("service-create-tenant")).toContain('rules: ["R13"]');
  });
});

describe("provider list caller context", () => {
  const providers: AuthConfig = [
    { provider: "jwt", jwt: { issuer: "https://staff.apso.test", audience: "staff" }, claims: { workspaceId: "org" } },
    { provider: "auth0", jwt: { issuer: "https://customers.apso.test", audience: "customers" }, claims: { workspaceId: "tenant_id" } },
  ];

  const makeGuard = async () => {
    const files = await generator("typescript").generateGuards([{ ...entities[1], mcp: true }], providers, relationshipMap);
    const code = fileOf(files, "guards/auth.guard.ts");
    const verifier = {
      ...jose,
      createRemoteJWKSet: (url: URL) => url.href,
      jwtVerify: async (encoded: string, key: string, options: any) => {
        const payload = jose.decodeJwt(encoded);
        if (key !== payload.key || !options.audience.includes(payload.aud)) throw new Error("Invalid token");
        return { payload };
      },
    };
    const exports = load(code, { jose: verifier });
    return { guard: new exports.AuthGuard(reflector), exports };
  };

  test("[206.18] each issuer records its own provider, tenant and user kind", async () => {
    const { guard } = await makeGuard();
    for (const [issuer, audience, claim, provider] of [
      ["https://staff.apso.test", "staff", "org", "jwt"],
      ["https://customers.apso.test", "customers", "tenant_id", "auth0"],
    ]) {
      const req = { headers: { authorization: `Bearer ${token({ iss: issuer, aud: audience, sub: "u1", [claim]: "1", key: `${issuer}/.well-known/jwks.json` })}` } };
      await guard.authenticate(req);
      expect((req as any).auth).toMatchObject({ issuer, provider, kind: "user", workspaceId: "1" });
    }
  });

  test("[206.19] an unlisted issuer is refused", async () => {
    const { guard } = await makeGuard();
    await expect(guard.authenticate({ headers: { authorization: `Bearer ${token({ iss: "https://other.apso.test", sub: "u1" })}` } })).rejects.toMatchObject({ status: 401 });
  });

  test("[206.20] the verifier receives only the selected issuer key and audience", async () => {
    const { guard } = await makeGuard();
    for (const changes of [{ key: "https://customers.apso.test/.well-known/jwks.json" }, { aud: "customers" }]) {
      const claims = { iss: "https://staff.apso.test", sub: "u1", aud: "staff", key: "https://staff.apso.test/.well-known/jwks.json", ...changes };
      await expect(guard.authenticate({ headers: { authorization: `Bearer ${token(claims)}` } })).rejects.toMatchObject({ status: 401 });
    }
  });

  test("[206.24] MCP configuration exposes both authorization servers", async () => {
    const { exports } = await makeGuard();
    expect(exports.MCP_SIGN_IN.authorizationServers).toEqual(["https://staff.apso.test", "https://customers.apso.test"]);
  });

  test("[206.25] user tenant scope remains a mandatory controller filter", async () => {
    const files = await generator("typescript").generateController({
      entity: entities[1], relationships: relationshipMap.Project, allEntities: entities, apiType: "rest", relationshipMap, auth: providers,
    });
    expect(files[0].content).toContain("filter: (req: any) => skipScope(req) ? {} : ({");
    expect(files[0].content).toContain("organizationId: req.organizationId");
  });
});
