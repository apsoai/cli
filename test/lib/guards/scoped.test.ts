import { afterAll, beforeAll, expect, describe, test } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
import * as vm from "vm";
import { execFileSync } from "child_process";
import { And, DataSource, EntitySchema, Equal, In } from "typeorm";
import { PGliteDriver } from "typeorm-pglite";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";
import { AuthConfig, Entity, GeneratorConfig, RelationshipMap } from "../../../src/lib/types";

// apsoai/cli#312: @Scoped('<Entity>') puts a hand-written route under the tenant scope.

const scoped: Entity[] = [
  { name: "Organization", fields: [{ name: "name", type: "text" }] },
  { name: "Project", scopeBy: "organizationId", fields: [{ name: "title", type: "text" }] },
];
const unscoped: Entity[] = [
  { name: "Organization", fields: [{ name: "name", type: "text" }] },
  { name: "Project", fields: [{ name: "title", type: "text" }] },
];
const relationshipMap: RelationshipMap = {
  Organization: [{ name: "Project", type: "OneToMany" }],
  Project: [{ name: "Organization", type: "ManyToOne" }],
};
const jwt: AuthConfig = { provider: "jwt", jwt: { issuer: "https://issuer.example.com/", audience: "api" } };

const render = async (entities: Entity[], auth?: AuthConfig) => {
  const config: GeneratorConfig = { rootFolder: "/tmp/scoped-test", entities, relationshipMap, apiType: "rest", language: "typescript" };
  const files = await new TypeScriptGenerator(config).generateGuards(entities, auth, relationshipMap);
  const file = (name: string) => files.find((f) => f.path === `guards/${name}`)?.content ?? "";
  return { index: file("index.ts"), scope: file("scope.guard.ts"), module: file("guards.module.ts") };
};

describe("@Scoped in the generated TypeScript guards", () => {
  test("[312.11] the guards index exports the decorators only when an entity is tenant-scoped", async () => {
    const withAuth = await render(scoped, jwt);
    const named = /export {([^}]*)} from '\.\/scope\.guard'/.exec(withAuth.index)?.[1] ?? "";
    for (const name of ["Scoped", "SCOPED_ENTITY", "ScopeWhere"]) expect(named).toMatch(new RegExp(`\\b${name}\\b`));
    expect(withAuth.scope).toMatch(/export const Scoped = /);
    expect(withAuth.module).toContain("@Scoped('<Entity>')");
    expect(withAuth.module).toContain("@ScopeWhere()");

    const noAuth = await render(scoped);
    expect(noAuth.scope).toMatch(/export const Scoped = /);
    expect(noAuth.scope).toMatch(/export const SCOPED_ENTITY = /);
    expect(noAuth.scope).toMatch(/export const ScopeWhere = /);
    expect(noAuth.index).toContain("export * from './scope.guard'");

    const none = await render(unscoped, jwt);
    expect(none.index).not.toContain("Scoped");
    expect(none.module).not.toContain("@Scoped");
  });

  test("[312.11] the guard reads SCOPED_ENTITY before it matches the path, and the decorator checks the entity name", async () => {
    const { scope } = await render(scoped, jwt);
    const check = scope.slice(scope.indexOf("private async check("));
    const reads = check.indexOf("SCOPED_ENTITY");
    expect(reads).toBeGreaterThan(-1);
    expect(reads).toBeLessThan(check.indexOf("path.match("));
    // The handler's decorator wins over the class's.
    expect(check).toMatch(/getAllAndOverride<[^>]*>\(\s*SCOPED_ENTITY,\s*\[context\.getHandler\(\), context\.getClass\(\)]/);
    expect(scope).toContain("is not a tenant-scoped entity");
    expect(scope).toContain("The route does not name the key of");
    // Own properties only, so @Scoped('constructor') is not an entity.
    expect(scope).toMatch(/hasOwn\(ENTITY_ROUTES, entity\)/);
    expect(scope).toContain("Object.prototype.hasOwnProperty.call(object, key)");
  });

  test("[312.11] In supports both direct tenant lists and nested scopes", async () => {
    const nested: Entity[] = [...scoped, { name: "Task", scopeBy: "project.organizationId", fields: [{ name: "title", type: "text" }] }];
    const map: RelationshipMap = {
      ...relationshipMap,
      Project: [...relationshipMap.Project, { name: "Task", type: "OneToMany" }],
      Task: [{ name: "Project", type: "ManyToOne" }],
    };
    const config: GeneratorConfig = { rootFolder: "/tmp/scoped-test", entities: nested, relationshipMap: map, apiType: "rest", language: "typescript" };
    const files = await new TypeScriptGenerator(config).generateGuards(nested, jwt, map);
    const scope = files.find((f) => f.path === "guards/scope.guard.ts")!.content;
    expect(scope).toMatch(/import {[^}]*\bIn\b[^}]*} from 'typeorm'/);
    const flat = await render(scoped, jwt);
    expect(flat.scope).toMatch(/import {[^}]*\bIn\b[^}]*} from 'typeorm'/);
  });

  test("[312.12] the access rules doc shows a scoped custom route", () => {
    const doc = fs.readFileSync(path.join(__dirname, "..", "..", "..", "docs", "access-rules.md"), "utf8");
    const section = doc.slice(doc.indexOf("## Custom routes"));
    expect(doc).toContain("## Custom routes");
    const example = /```ts\n([\S\s]*?)```/.exec(section)?.[1] ?? "";
    expect(example).toContain("@Scoped('Project')");
    expect(example).toContain("@ScopeWhere()");
    expect(example).toMatch(/@Controller\('reports\//);
    expect(section).toMatch(/tenant scope only/);
    expect(section).toMatch(/@Permission/);
    expect(section).toMatch(/relation/);
    // Every repository call reads through the caller's tenant, the row routes included.
    const calls = example.match(/\.(find|findOne|findBy|findOneBy|update|delete|count)\([^\n]*/g) ?? [];
    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls) expect(call).toMatch(/{ where }|\.{3}where\b/);
    expect(example).not.toMatch(/where: { id:/);
  });
});

/**
 * Loads a rendered scope.guard.ts with stand-ins for Nest and TypeORM, so a
 * test can run the guard's check against a request.
 */
class Forbidden extends Error {}
class ServerError extends Error {}
const noop = () => null;
const decorator = () => noop;
const loadGuard = (source: string) => {
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true },
  }).outputText;
  const stubs: Record<string, unknown> = {
    "@nestjs/common": {
      BadRequestException: class extends Error {},
      ConflictException: class extends Error {},
      ForbiddenException: Forbidden,
      InternalServerErrorException: ServerError,
      Injectable: decorator,
      SetMetadata: decorator,
      // The factory stays reachable, so a test can run the param decorator.
      createParamDecorator: (factory: unknown) => Object.assign(() => noop, { factory }),
    },
    "@nestjs/core": { Reflector: class {} },
    "@nestjs/typeorm": { InjectRepository: decorator },
    typeorm: { And, Equal, In },
    "./auth.guard": { IS_PUBLIC_KEY: "isPublic", Public: decorator },
  };
  const module = { exports: {} as any };
  const load = (name: string) => (name in stubs ? stubs[name] : new Proxy({}, { get: () => class {} }));
  const wrapped = vm.runInThisContext(`(function (require, module, exports) {${js}\n})`);
  wrapped(load, module, module.exports);
  return module.exports;
};
const runGuard = (exports: any, scoped: unknown, request: any, repos: { project?: any; task?: any; dataSource?: any }) => {
  const reflector = { getAllAndOverride: (key: string) => (key === exports.SCOPED_ENTITY ? scoped : null) };
  const guard = new exports.ScopeGuard(reflector, repos.project, repos.task, repos.dataSource);
  const context = { getHandler: noop, getClass: noop, switchToHttp: () => ({ getRequest: () => request }) };
  return guard.canActivate(context);
};

describe("@Scoped guard behaviour", () => {
  test("[312.2] a HEAD request that names another tenant's row is checked as a read of that row", async () => {
    const { scope } = await render(scoped, jwt);
    const guard = loadGuard(scope);
    const project = {
      metadata: { findColumnWithPropertyName: noop },
      findOne: async () => ({ id: "p2", organizationId: "o2" }),
    };
    const request = { method: "HEAD", params: { id: "p2" }, auth: { organizationId: "o1", roles: [] } };
    await expect(runGuard(guard, { route: "projects", key: { id: "id" } }, request, { project })).rejects.toBeInstanceOf(Forbidden);
  });

  test("[312.14] a key option must map route params onto every key column, once each", async () => {
    const { scope } = await render(scoped, jwt);
    const scopedFor: (entity: string, options?: unknown) => unknown = loadGuard(scope).Scoped;
    expect(() => scopedFor("Project", { key: { projectId: "id" } })).not.toThrow();
    expect(() => scopedFor("Project")).not.toThrow();
    const refused = "@Scoped('Project'): the key option must map route params onto the key columns of Project (id)";
    expect(() => scopedFor("Project", { key: {} })).toThrow(refused);
    expect(() => scopedFor("Project", { key: { slug: "title" } })).toThrow(refused);
    expect(() => scopedFor("Project", { key: { projectId: "id", other: "title" } })).toThrow(refused);
    expect(() => scopedFor("Project", { key: { a: "id", b: "id" } })).toThrow(refused);
  });

  test("[312.18] nested scopes through the same foreign key keep only the parents that pass both", async () => {
    const entities: Entity[] = [
      { name: "Organization", fields: [{ name: "name", type: "text" }] },
      { name: "User", fields: [{ name: "name", type: "text" }] },
      { name: "Project", scopeBy: "organizationId", fields: [{ name: "title", type: "text" }] },
      { name: "Task", scopeBy: ["project.userId", "project.organizationId"], fields: [{ name: "title", type: "text" }] },
    ];
    const map: RelationshipMap = {
      Organization: [{ name: "Project", type: "OneToMany" }],
      User: [{ name: "Project", type: "OneToMany" }],
      Project: [
        { name: "Organization", type: "ManyToOne" },
        { name: "User", type: "ManyToOne" },
        { name: "Task", type: "OneToMany" },
      ],
      Task: [{ name: "Project", type: "ManyToOne" }],
    };
    const config: GeneratorConfig = { rootFolder: "/tmp/scoped-test", entities, relationshipMap: map, apiType: "rest", language: "typescript" };
    const files = await new TypeScriptGenerator(config).generateGuards(entities, jwt, map);
    const guard = loadGuard(files.find((f) => f.path === "guards/scope.guard.ts")!.content);
    // The caller owns project a; project b is another user's in the same organization.
    const parents = {
      metadata: { primaryColumns: [{ propertyName: "id" }] },
      find: async ({ where }: any) => (where.userId ? [{ id: "a" }] : [{ id: "a" }, { id: "b" }]),
    };
    const request: any = { method: "GET", params: {}, auth: { organizationId: "o1", userId: "u1", roles: [] } };
    await runGuard(guard, { route: "tasks", key: { id: "id" } }, request, { dataSource: { getRepository: () => parents } });
    expect(request.apsoScope.projectId).toEqual(["a"]);
    // eslint-disable-next-line new-cap
    expect(request.apsoScopeWhere).toEqual({ projectId: And(In(["a"]), In(["a"])) });
  });

  test("[312.18] direct and nested scopes on one column both constrain the query, in either order", async () => {
    const task = new EntitySchema({
      name: "ScopedTask",
      columns: { id: { type: Number, primary: true }, projectId: { type: Number } },
    });
    const db = new DataSource({ type: "postgres", driver: new PGliteDriver().driver, entities: [task], synchronize: true });
    await db.initialize();
    try {
      const repo = db.getRepository(task);
      await repo.insert([{ id: 1, projectId: 1 }, { id: 2, projectId: 2 }]);
      for (const scopeBy of [["project.organizationId", "projectId"], ["projectId", "project.organizationId"]]) {
        const entities: Entity[] = [...scoped, { name: "Task", scopeBy, fields: [] }];
        const map: RelationshipMap = { ...relationshipMap, Task: [{ name: "Project", type: "ManyToOne" }] };
        const config: GeneratorConfig = { rootFolder: "/tmp/scoped-test", entities, relationshipMap: map, apiType: "rest", language: "typescript" };
        // eslint-disable-next-line no-await-in-loop
        const files = await new TypeScriptGenerator(config).generateGuards(entities, jwt, map);
        const guard = loadGuard(files.find((f) => f.path === "guards/scope.guard.ts")!.content);
        for (const [parents, projectId, expected] of [
          [[1], "2", []],
          [[1, 2], "2", [2]],
          [[], "1", []],
        ] as [number[], string, number[]][]) {
          const request: any = { method: "GET", params: {}, auth: { organizationId: "o1", projectId, roles: [] } };
          const parentRepo = { metadata: { primaryColumns: [{ propertyName: "id" }] }, find: async () => parents.map((id) => ({ id })) };
          // eslint-disable-next-line no-await-in-loop
          await runGuard(guard, { route: "tasks", key: { id: "id" } }, request, { dataSource: { getRepository: () => parentRepo } });
          // eslint-disable-next-line no-await-in-loop
          const rows = await repo.find({ where: request.apsoScopeWhere });
          expect(rows.map((row) => row.id)).toEqual(expected);
        }
      }
    } finally {
      await db.destroy();
    }
  });

  test("the body-id mutation still removes the generated guard's key checks", async () => {
    const { scope } = await render(scoped, jwt);
    const script = `
      import assert from 'node:assert/strict';
      import { createRequire } from 'node:module';
      import { MUTATIONS } from './scripts/access-mutations.mjs';
      const { format } = createRequire(import.meta.url)('prettier');
      let source = '';
      for await (const chunk of process.stdin) source += chunk;
      source = format(source, { parser: 'typescript' });
      for (const [file, find, replace] of MUTATIONS.find((m) => m.id === 'body-id').typescript) {
        if (!file.endsWith('/scope.guard.ts')) continue;
        const after = source.replace(find, replace);
        assert(after !== source, 'body-id mutation must apply: ' + find);
        source = after;
      }
    `;
    execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: path.resolve(__dirname, "../../.."), input: scope });
  });
});


// A request from a member of organization 1 whose auth context names P2 (project 2) as its projectId.
const taskRequest = (method: string, params: Record<string, string> = {}, routePath = "/reports/tasks") => ({
  method,
  params,
  route: { path: routePath },
  body: { title: "Leak" },
  auth: { organizationId: "1", projectId: "2", roles: [] as string[] },
});

describe("@Scoped revision 2", () => {
  test("[312.20] a decorator naming an entity with an empty scopeBy stops at start-up", async () => {
    const entities: Entity[] = [...scoped, { name: "Note", scopeBy: [], fields: [{ name: "body", type: "text" }] }];
    const config: GeneratorConfig = { rootFolder: "/tmp/scoped-test", entities, relationshipMap, apiType: "rest", language: "typescript" };
    const files = await new TypeScriptGenerator(config).generateGuards(entities, jwt, relationshipMap);
    const scopedFor: (entity: string) => unknown = loadGuard(files.find((f) => f.path === "guards/scope.guard.ts")!.content).Scoped;
    let message = "";
    try {
      scopedFor("Note");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("@Scoped('Note'): Note is not a tenant-scoped entity");
    const listed = message.slice(message.indexOf("Tenant-scoped entities:"));
    expect(listed).toContain("Project");
    expect(listed).not.toContain("Note");
    expect(() => scopedFor("Project")).not.toThrow();
  });

  test("[312.21] the break-each-rule gate still removes the service caller exemption from the TypeScript guard", async () => {
    const entities: Entity[] = [
      ...scoped,
      { name: "Task", scopeBy: "project.organizationId", fields: [{ name: "title", type: "text" }] },
      { name: "Ticket", scopeBy: "organizationId", scopeOptions: { bypassRoles: ["support"] }, fields: [{ name: "title", type: "text" }] },
    ];
    const map: RelationshipMap = {
      Organization: [{ name: "Project", type: "OneToMany" }, { name: "Ticket", type: "OneToMany" }],
      Project: [{ name: "Organization", type: "ManyToOne" }, { name: "Task", type: "OneToMany" }],
      Task: [{ name: "Project", type: "ManyToOne" }],
      Ticket: [{ name: "Organization", type: "ManyToOne" }],
    };
    const config: GeneratorConfig = { rootFolder: "/tmp/scoped-test", entities, relationshipMap: map, apiType: "rest", language: "typescript" };
    const files = await new TypeScriptGenerator(config).generateGuards(entities, jwt, map);
    const root = path.resolve(__dirname, "../../..");
    // Formatted as apso generate formats src/autogen: the bundled Biome and its config.
    const scope = execFileSync(
      process.execPath,
      [require.resolve("@biomejs/biome/bin/biome"), "format", "--stdin-file-path=scope.guard.ts", `--config-path=${path.join(root, "src", "lib", "biome")}`],
      { input: files.find((f) => f.path === "guards/scope.guard.ts")!.content },
    ).toString();
    const script = `
      import { MUTATIONS } from './scripts/access-mutations.mjs';
      let source = '';
      for await (const chunk of process.stdin) source += chunk;
      const missed = [];
      let unscoped = '';
      for (const mutation of MUTATIONS) {
        let mutated = source;
        for (const [file, find, replace] of mutation.typescript ?? []) {
          if (!file.endsWith('/scope.guard.ts')) continue;
          const after = mutated.replace(find, replace);
          if (after === mutated) missed.push(mutation.id + ': ' + find);
          mutated = after;
        }
        if (mutation.id === 'service-caller-unscoped') unscoped = mutated;
      }
      process.stdout.write(JSON.stringify({ missed, unscoped }));
    `;
    const out = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root, input: scope }).toString());
    expect(out.missed).toEqual([]);
    const check = out.unscoped.slice(out.unscoped.indexOf("private async check("), out.unscoped.indexOf("private scopeWhere("));
    expect(check).not.toContain("request.auth?.serviceId");
  });

  describe("[312.22] a write cannot store a foreign key to another tenant's parent through a direct scope value", () => {
    const entities: Entity[] = [...scoped, { name: "Task", scopeBy: ["projectId", "project.organizationId"], fields: [{ name: "title", type: "text" }] }];
    const map: RelationshipMap = {
      Organization: [{ name: "Project", type: "OneToMany" }],
      Project: [{ name: "Organization", type: "ManyToOne" }, { name: "Task", type: "OneToMany" }],
      Task: [{ name: "Project", type: "ManyToOne" }],
    };
    // Organization 1 owns project 1 (P1); project 2 (P2) is organization 2's.
    // The caller's auth context names P2 as its projectId.
    const setup = async () => {
      const config: GeneratorConfig = { rootFolder: "/tmp/scoped-test", entities, relationshipMap: map, apiType: "rest", language: "typescript" };
      const files = await new TypeScriptGenerator(config).generateGuards(entities, jwt, map);
      const guard = loadGuard(files.find((f) => f.path === "guards/scope.guard.ts")!.content);
      const parents = {
        metadata: { primaryColumns: [{ propertyName: "id" }] },
        find: async ({ where }: any) => (String(where.organizationId) === "1" ? [{ id: 1 }] : [{ id: 2 }]),
      };
      const dataSource = {
        getMetadata: () => ({ relations: [], primaryColumns: [{ propertyName: "id", isGenerated: true }], findColumnWithPropertyName: noop }),
        getRepository: () => parents,
      };
      // K1 is under P1 in organization 1.
      const task = { metadata: { findColumnWithPropertyName: noop }, findOne: async () => ({ id: 1, projectId: 1, project: { organizationId: "1" } }) };
      return { guard, dataSource, task, request: taskRequest };
    };
    test("[312.22] a decorated POST with no projectId in the body is refused", async () => {
      const { guard, dataSource, task, request } = await setup();
      const req = request("POST");
      await expect(runGuard(guard, { route: "tasks", key: { id: "id" } }, req, { task, dataSource })).rejects.toBeInstanceOf(Forbidden);
    });

    test("[312.22] a decorated PATCH of task K1 with no projectId in the body is refused", async () => {
      const { guard, dataSource, task, request } = await setup();
      const req = request("PATCH", { id: "1" });
      await expect(runGuard(guard, { route: "tasks", key: { id: "id" } }, req, { task, dataSource })).rejects.toBeInstanceOf(Forbidden);
    });

    test("[312.22] a generated POST /Tasks with no projectId in the body is refused", async () => {
      const { guard, dataSource, task, request } = await setup();
      const req = request("POST", {}, "/Tasks");
      await expect(runGuard(guard, undefined, req, { task, dataSource })).rejects.toBeInstanceOf(Forbidden);
    });

    test("[312.22] the same POST passes when the auth context names the caller's own project", async () => {
      const { guard, dataSource, task, request } = await setup();
      const req: any = request("POST");
      req.auth.projectId = "1";
      await expect(runGuard(guard, { route: "tasks", key: { id: "id" } }, req, { task, dataSource })).resolves.toBe(true);
      expect(String(req.body.projectId)).toBe("1");
    });
  });
});


// A member of the given tenant, and a request to a reports/* route.
const member = (org: string, roles: string[] = ["member"]) => ({ organizationId: org, roles });
type Call = { params?: Record<string, unknown>; body?: any; path?: string };
const request = (method: string, auth: any, { params = {}, body, path = "/reports/projects" }: Call = {}) =>
  ({ method, params, body, auth, route: { path } });

/**
 * The guard on the auth smoke schema, on PGlite: each handler below does what
 * the matching reports/* controller in scripts/auth-smoke.mjs does, with the
 * where clause the guard leaves for @ScopeWhere(). The same scenarios also run
 * end to end in the auth-smoke (typescript) CI job.
 */
describe("@Scoped on the auth smoke schema", () => {
  const smoke: Entity[] = [
    { name: "Organization", fields: [{ name: "name", type: "text" }] },
    { name: "Project", scopeBy: "organizationId", fields: [{ name: "title", type: "text" }] },
    { name: "Task", scopeBy: "project.organizationId", fields: [{ name: "title", type: "text" }] },
    { name: "Ticket", scopeBy: "organizationId", scopeOptions: { bypassRoles: ["support"] }, fields: [{ name: "title", type: "text" }] },
  ];
  const smokeMap: RelationshipMap = {
    Organization: [{ name: "Project", type: "OneToMany" }, { name: "Ticket", type: "OneToMany" }],
    Project: [{ name: "Organization", type: "ManyToOne" }, { name: "Task", type: "OneToMany" }, { name: "Ticket", type: "OneToMany" }],
    Task: [{ name: "Project", type: "ManyToOne" }],
    Ticket: [{ name: "Organization", type: "ManyToOne" }, { name: "Project", type: "ManyToOne" }],
  };
  const id = { type: Number, primary: true, generated: true } as const;
  const schemas = [
    new EntitySchema<any>({ name: "Organization", columns: { id, name: { type: String } } }),
    new EntitySchema<any>({
      name: "Project",
      columns: { id, title: { type: String }, organizationId: { type: Number } },
      relations: { organization: { type: "many-to-one", target: "Organization", joinColumn: { name: "organizationId" } } },
    }),
    new EntitySchema<any>({
      name: "Task",
      columns: { id, title: { type: String }, projectId: { type: Number } },
      relations: { project: { type: "many-to-one", target: "Project", joinColumn: { name: "projectId" } } },
    }),
    new EntitySchema<any>({
      name: "Ticket",
      columns: { id, title: { type: String }, organizationId: { type: Number }, projectId: { type: Number, nullable: true } },
      relations: {
        organization: { type: "many-to-one", target: "Organization", joinColumn: { name: "organizationId" } },
        project: { type: "many-to-one", target: "Project", joinColumn: { name: "projectId" } },
      },
    }),
  ];
  const PROJECT = { route: "projects", key: { id: "id" } };
  const TICKET = { route: "tickets", key: { id: "id" } };
  let db: DataSource;
  let guard: any;
  // Organization 1 owns P1 (id 1) and K1; organization 2 owns P2 (id 2), K2 and T2; organization 3 owns nothing.
  const P1 = 1;
  const P2 = 2;
  const repo = (name: string) => db.getRepository(name);
  // The generated constructor takes one repository per scoped entity, in schema order, then the DataSource.
  const run = (scoped: unknown, req: any) => {
    const reflector = { getAllAndOverride: (key: string) => (key === guard.SCOPED_ENTITY ? scoped : null) };
    const instance = new guard.ScopeGuard(reflector, repo("Project"), repo("Task"), repo("Ticket"), db);
    const context = { getHandler: noop, getClass: noop, switchToHttp: () => ({ getRequest: () => req }) };
    return instance.canActivate(context);
  };

  beforeAll(async () => {
    const config: GeneratorConfig = { rootFolder: "/tmp/scoped-test", entities: smoke, relationshipMap: smokeMap, apiType: "rest", language: "typescript" };
    const files = await new TypeScriptGenerator(config).generateGuards(smoke, jwt, smokeMap);
    const source = files.find((f) => f.path === "guards/scope.guard.ts")!.content;
    expect(source).toMatch(/projectRepository[\S\s]*taskRepository[\S\s]*ticketRepository[\S\s]*private dataSource/);
    guard = loadGuard(source);
    db = new DataSource({ type: "postgres", driver: new PGliteDriver().driver, entities: schemas, synchronize: true });
    await db.initialize();
    await repo("Organization").insert([{ name: "Custom 1" }, { name: "Custom 2" }, { name: "Custom 3" }]);
    await repo("Project").insert([{ title: "Custom P1", organizationId: 1 }, { title: "Custom P2 secret", organizationId: 2 }]);
    await repo("Task").insert([{ title: "K1", projectId: P1 }, { title: "K2", projectId: P2 }]);
    await repo("Ticket").insert([{ title: "T2", organizationId: 2 }]);
  });
  afterAll(async () => {
    await db?.destroy();
  });

  test("a scoped list uses the assigned tenant values, including an empty list", async () => {
    const req: any = request("GET", member("1"));
    req.organizationId = [1];
    await expect(run(PROJECT, req)).resolves.toBe(true);
    const assigned = await repo("Project").findBy(req.apsoScopeWhere);
    expect(assigned.map((row) => row.organizationId)).toEqual([1]);

    req.organizationId = [];
    await expect(run(PROJECT, req)).resolves.toBe(true);
    expect(await repo("Project").findBy(req.apsoScopeWhere)).toEqual([]);
  });

  test("[312.1] a decorated custom route returns a row in the caller's tenant", async () => {
    const req: any = request("GET", member("1"), { params: { id: String(P1) } });
    await expect(run(PROJECT, req)).resolves.toBe(true);
    const row: any = await repo("Project").findOne({ where: { ...req.apsoScopeWhere, id: P1 } });
    expect(row?.id).toBe(P1);
  });

  test("[312.3] a decorated custom route answers 403 for a caller with no tenant", async () => {
    const noTenant = { roles: ["member"] };
    await expect(run(PROJECT, request("GET", noTenant))).rejects.toThrow("No tenant in the auth context");
    await expect(run(PROJECT, request("GET", noTenant))).rejects.toBeInstanceOf(Forbidden);
    await expect(run(PROJECT, request("GET", noTenant, { params: { id: String(P1) } }))).rejects.toBeInstanceOf(Forbidden);
  });

  test("[312.4] a decorated custom list route returns only the caller's tenant rows", async () => {
    const req: any = request("GET", member("1"));
    await expect(run(PROJECT, req)).resolves.toBe(true);
    const rows = await repo("Project").find({ where: req.apsoScopeWhere });
    const ids = rows.map((r: any) => r.id);
    expect(ids).toContain(P1);
    expect(ids).not.toContain(P2);
  });

  test("[312.5] a decorated custom write route stores the caller's tenant over the one in the body", async () => {
    const req: any = request("POST", member("1"), { body: { title: "Custom", organizationId: 2 } });
    await expect(run(PROJECT, req)).resolves.toBe(true);
    const result = await repo("Project").insert(req.body);
    const stored: any = await repo("Project").findOneBy({ id: result.identifiers[0].id });
    expect(String(stored.organizationId)).toBe("1");
    await repo("Project").delete(stored.id);
  });

  test("[312.6] a decorated custom write route refuses a foreign key to another tenant's row", async () => {
    const req = request("POST", member("1"), { body: { title: "Leak", projectId: P2 }, path: "/reports/tickets" });
    await expect(run(TICKET, req)).rejects.toBeInstanceOf(Forbidden);
    expect(await repo("Ticket").countBy({ title: "Leak" })).toBe(0);
  });

  test("[312.7] a bypass role reaches another tenant's row through a decorated custom route", async () => {
    const t2: any = await repo("Ticket").findOneByOrFail({ title: "T2" });
    const req: any = request("GET", member("1", ["support"]), { params: { id: String(t2.id) }, path: "/reports/tickets/:id" });
    await expect(run(TICKET, req)).resolves.toBe(true);
    const row: any = await repo("Ticket").findOne({ where: { ...req.apsoScopeWhere, id: t2.id } });
    expect(row?.id).toBe(t2.id);
    const denied = request("GET", member("1"), { params: { id: String(t2.id) }, path: "/reports/tickets/:id" });
    await expect(run(TICKET, denied)).rejects.toBeInstanceOf(Forbidden);
  });

  test("[312.8] a service caller passes a decorated custom route without a tenant", async () => {
    const req: any = request("GET", { serviceId: "svc" }, { params: { id: String(P2) } });
    await expect(run(PROJECT, req)).resolves.toBe(true);
    const row: any = await repo("Project").findOne({ where: { ...req.apsoScopeWhere, id: P2 } });
    expect(row?.id).toBe(P2);
  });

  test("[312.9] a decorator naming an entity that is not in ENTITY_SCOPES stops the service at start-up", () => {
    const scopedFor: (entity: string) => unknown = guard.Scoped;
    for (const entity of ["Invoice", "Projct"]) {
      expect(() => scopedFor(entity)).toThrow(`@Scoped('${entity}'): ${entity} is not a tenant-scoped entity`);
    }
  });

  test("[312.10] a custom route without the decorator behaves as it does today", async () => {
    const raw = request("GET", member("1"), { params: { id: String(P2) }, path: "/reports/raw-projects/:id" });
    await expect(run(undefined, raw)).resolves.toBe(true);
    const generated = request("GET", member("1"), { params: { id: String(P2) }, path: "/Projects/:id" });
    await expect(run(undefined, generated)).rejects.toBeInstanceOf(Forbidden);
  });

  test("[312.13] a decorated route whose parameters do not name the entity key is refused", async () => {
    const req = request("GET", member("1"), { params: { projectId: String(P2) }, path: "/reports/projects/by-key/:projectId" });
    await expect(run(PROJECT, req)).rejects.toThrow("The route does not name the key of Project");
    await expect(run(PROJECT, req)).rejects.toBeInstanceOf(Forbidden);
  });

  test("[312.15] a decorated custom update or delete is held to the caller's tenant", async () => {
    await expect(run(PROJECT, request("PATCH", member("1"), { params: { id: String(P2) }, body: { title: "Taken" } }))).rejects.toBeInstanceOf(Forbidden);
    await expect(run(PROJECT, request("DELETE", member("1"), { params: { id: String(P2) } }))).rejects.toBeInstanceOf(Forbidden);
    const p2: any = await repo("Project").findOneBy({ id: P2 });
    expect(p2?.title).toBe("Custom P2 secret");

    const req: any = request("PATCH", member("1"), { params: { id: String(P1) }, body: { title: "Renamed", organizationId: 2 } });
    await expect(run(PROJECT, req)).resolves.toBe(true);
    await repo("Project").update({ ...req.apsoScopeWhere, id: P1 }, req.body);
    const p1: any = await repo("Project").findOneBy({ id: P1 });
    expect(p1.title).toBe("Renamed");
    expect(String(p1.organizationId)).toBe("1");
    await repo("Project").update({ id: P1 }, { title: "Custom P1" });
  });

  test("[312.16] a decorated POST action on one row checks that row", async () => {
    const other = request("POST", member("1"), { params: { id: String(P2) }, body: {}, path: "/reports/projects/:id/archive" });
    await expect(run(PROJECT, other)).rejects.toBeInstanceOf(Forbidden);
    const own = request("POST", member("1"), { params: { id: String(P1) }, body: {}, path: "/reports/projects/:id/archive" });
    await expect(run(PROJECT, own)).resolves.toBe(true);
  });

  test("[312.17] a service caller and a bypass role list every tenant through a decorated list route", async () => {
    const service: any = request("GET", { serviceId: "svc" });
    await expect(run(PROJECT, service)).resolves.toBe(true);
    const rows = await repo("Project").find({ where: service.apsoScopeWhere });
    const ids = rows.map((r: any) => r.id);
    expect(ids).toEqual(expect.arrayContaining([P1, P2]));

    const support: any = request("GET", member("1", ["support"]), { path: "/reports/tickets" });
    await expect(run(TICKET, support)).resolves.toBe(true);
    const found = await repo("Ticket").find({ where: support.apsoScopeWhere });
    const tickets = found.map((r: any) => r.title);
    expect(tickets).toContain("T2");
  });

  test("[312.19] @ScopeWhere on a route without @Scoped fails closed", async () => {
    const req: any = request("GET", member("1"), { path: "/reports/raw-projects" });
    await expect(run(undefined, req)).resolves.toBe(true);
    const context = { switchToHttp: () => ({ getRequest: () => req }) };
    expect(() => guard.ScopeWhere.factory(undefined, context)).toThrow(ServerError);
    expect(() => guard.ScopeWhere.factory(undefined, context)).toThrow("@ScopeWhere() is used on a route without @Scoped()");
  });
});
