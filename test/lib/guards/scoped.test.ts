import { expect, describe, test } from "@jest/globals";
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

  test("[312.11] In is imported only where a nested scope uses it", async () => {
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
    expect(flat.scope).not.toMatch(/import {[^}]*\bIn\b[^}]*} from 'typeorm'/);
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
      InternalServerErrorException: class extends Error {},
      Injectable: decorator,
      SetMetadata: decorator,
      createParamDecorator: () => decorator,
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
