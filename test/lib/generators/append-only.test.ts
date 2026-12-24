import { describe, expect, jest, test } from "@jest/globals";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as ts from "typescript";
import { ApsorcType, parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { createGenerator } from "../../../src/lib/generators";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";
import { GeneratedFile, GeneratorConfig } from "../../../src/lib/types";
import { generateAllFrom } from "../../helpers/generate-all";
import { loadRestRequest, restGuardSources } from "../../helpers/rest-guard";

// apsoai/cli#291: an appendOnly entity serves list, get and create only.
const FIXTURE = path.join(__dirname, "..", "..", "fixtures", "append-only.apsorc");
const fixture = (): ApsorcType => JSON.parse(fs.readFileSync(FIXTURE).toString());

/** The fixture with AuditEvent changed. */
const withAuditEvent = (change: (entity: Record<string, unknown>) => void): ApsorcType => {
  const apsorc = fixture() as unknown as { entities: Record<string, unknown>[] };
  change(apsorc.entities.find((e) => e.name === "AuditEvent")!);
  return apsorc as unknown as ApsorcType;
};

const controllerOf = (files: Map<string, string>) => files.get("AuditEvent/AuditEvent.controller.ts")!;
const dtoOf = (files: Map<string, string>) => files.get("AuditEvent/dtos/AuditEvent.dto.ts")!;

/** The object literal passed to @Crud, as text. */
const crudOptions = (controller: string): string => {
  const start = controller.indexOf("@Crud(");
  const end = controller.indexOf("\n})", start);
  return controller.slice(start, end);
};

/**
 * Type-check generated files with the compiler. Packages the generated code
 * imports are declared as untyped modules, so the check covers the generated
 * files themselves: their syntax and every name they import from each other.
 * The jest spec scaffolds are left out, and so is "cannot use a namespace as
 * a type" (TS2709), which an untyped module gives for each type it exports.
 */
/**
 * An import of a package: from "x" or from 'x', where x does not start with a dot.
 * The quote marks are escaped so that the Factory acceptance check, which reads
 * this file as tokens, does not read them as the start of a string.
 */
// eslint-disable-next-line unicorn/better-regex
const FROM_PACKAGE = /from\s+[\u0022\u0027]([^\u0022\u0027.][^\u0022\u0027]*)[\u0022\u0027]/g;

const compileErrors = (files: Map<string, string>): string[] => {
  const root = "/apso-gen/";
  const sources = new Map<string, string>();
  const packages = new Set<string>();
  for (const [file, content] of files) {
    // index.ts imports the modules, which generateAllFrom does not write.
    if (!file.endsWith(".ts") || file.endsWith(".spec.ts") || file === "index.ts") continue;
    sources.set(root + file, content);
    for (const m of content.matchAll(FROM_PACKAGE)) packages.add(m[1]);
  }
  sources.set(
    root + "externals.d.ts",
    [...packages].map((p) => `declare module "${p}";`).join("\n") +
"\ndeclare namespace Reflect { function defineMetadata(...args: any[]): void; function getMetadata(...args: any[]): any; }\n"
  );
  const options: ts.CompilerOptions = {
    noEmit: true,
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    experimentalDecorators: true,
    strict: false,
    skipLibCheck: true,
    types: ["node"],
    typeRoots: [path.join(__dirname, "..", "..", "..", "node_modules", "@types")],
  };
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists, readFile } = host;
  host.getSourceFile = (name, version, ...rest) =>
    sources.has(name) ? ts.createSourceFile(name, sources.get(name)!, version) : getSourceFile(name, version, ...rest);
  host.fileExists = (name) => sources.has(name) || fileExists(name);
  host.readFile = (name) => sources.get(name) ?? readFile(name);
  const { directoryExists } = host;
  host.directoryExists = (name) => name.startsWith(root) || name === root.slice(0, -1) || (directoryExists?.(name) ?? false);
  const program = ts.createProgram([...sources.keys()], options, host);
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => d.code !== 2709)
    .map((d) => `${d.file?.fileName ?? ""}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
};

describe("an appendOnly entity in a TypeScript service", () => {
  test("[291.2] the controller overrides list, get and create, and @Crud excludes the other routes", async () => {
    const controller = controllerOf(await generateAllFrom("typescript", fixture()));
    for (const route of ["getManyBase", "getOneBase", "createOneBase", "createManyBase"])
      expect(controller).toContain(`@Override('${route}')`);
    expect(crudOptions(controller)).toMatch(
      /routes: {\s*exclude: \['updateOneBase', 'replaceOneBase', 'deleteOneBase', 'recoverOneBase']/
    );
  });

  test("[291.3] no PATCH, PUT or DELETE handler, no update DTO, and the service compiles", async () => {
    const files = await generateAllFrom("typescript", fixture());
    const controller = controllerOf(files);
    for (const text of ["updateOneBase(", "replaceOneBase(", "deleteOneBase(", "AuditEventUpdate"])
      expect(controller).not.toContain(text);
    expect(dtoOf(files)).not.toMatch(/class AuditEventUpdate\b/);
    expect(files.get("AuditEvent/AuditEvent.controller.spec.ts")).not.toMatch(/update|replace|delete/i);
    expect(compileErrors(files)).toEqual([]);
  });

  test("[291.4] with mcp: true the controller has list, get and create tools only", async () => {
    const controller = controllerOf(await generateAllFrom("typescript", fixture()));
    for (const tool of ["list_audit_events", "get_audit_event", "create_audit_event"])
      expect(controller).toContain(`name: '${tool}'`);
    for (const tool of ["update_audit_event", "delete_audit_event"]) expect(controller).not.toContain(tool);
  });

  test.each([
    [
      'has no "appendOnly" key',
      (e: Record<string, unknown>) => {
        delete e.appendOnly;
      },
    ],
    [
      'sets "appendOnly" to false',
      (e: Record<string, unknown>) => {
        e.appendOnly = false;
      },
    ],
  ])("[291.7] an entity that %s keeps its update and delete routes", async (_setting, change) => {
    const files = await generateAllFrom("typescript", withAuditEvent(change));
    const controller = controllerOf(files);
    for (const route of ["updateOneBase", "replaceOneBase", "deleteOneBase"])
      expect(controller).toContain(`@Override('${route}')`);
    expect(crudOptions(controller)).not.toContain("routes");
    expect(controller).not.toContain("insertOnly");
    expect(dtoOf(files)).toMatch(/class AuditEventUpdate\b/);
    for (const tool of ["update_audit_event", "delete_audit_event"]) expect(controller).toContain(tool);
    expect(compileErrors(files)).toEqual([]);
  });

  test("[291.7] no appendOnly key and appendOnly false give the same files", async () => {
    const without = await generateAllFrom(
      "typescript",
      withAuditEvent((e) => {
        delete e.appendOnly;
      })
    );
    const off = await generateAllFrom(
      "typescript",
      withAuditEvent((e) => {
        e.appendOnly = false;
      })
    );
    expect([...off]).toEqual([...without]);
  });

  test("[291.13] the controller sets insertOnly for every caller when the entity has no scopeBy", async () => {
    const controller = controllerOf(await generateAllFrom("typescript", fixture()));
    expect(controller).toContain("import { Crud, CrudAuth, ");
    expect(controller).toContain("@CrudAuth({ insertOnly: () => true })");
  });

  test("[291.13] the controller sets insertOnly for every caller, a service caller too, when the entity has a scopeBy", async () => {
    const apsorc = withAuditEvent((e) => {
      e.scopeBy = "workspaceId";
    });
    const { entities, relationshipMap } = parseApsorcV2(apsorc);
    const auth = { provider: "jwt", jwt: { issuer: "https://issuer.test" } } as never;
    const config: GeneratorConfig = { language: "typescript", rootFolder: ".", apiType: "rest", entities, relationshipMap, auth };
    const entity = entities.find((e) => e.name === "AuditEvent")!;
    const [controller] = await new TypeScriptGenerator(config).generateController({
      entity,
      relationships: relationshipMap.AuditEvent,
      allEntities: entities,
      apiType: "rest",
      relationshipMap,
      auth,
    });
    expect(controller.content).toContain("insertOnly: () => true,");
    expect(controller.content).not.toContain("insertOnly: (req: any) =>");
    expect(controller.content).toContain("skipScope(req)");
  });

  test.each([["true"], [1]])("[291.5] generate refuses appendOnly %p", (value) => {
    const { entities, relationshipMap } = parseApsorcV2(
      withAuditEvent((e) => {
        e.appendOnly = value;
      })
    );
    const config: GeneratorConfig = { language: "typescript", rootFolder: ".", apiType: "rest", entities, relationshipMap };
    expect(createGenerator(config).validateConfig(config).errors).toContain(
      "AuditEvent.appendOnly must be true or false"
    );
  });

  test("[291.14] generate refuses a cascading foreign key before it writes a file", () => {
    const apsorc = fixture() as unknown as { relationships: Record<string, unknown>[] };
    apsorc.relationships[1].cascadeDelete = true;
    const { entities, relationshipMap } = parseApsorcV2(apsorc as unknown as ApsorcType);
    const config: GeneratorConfig = { language: "typescript", rootFolder: ".", apiType: "rest", entities, relationshipMap };
    expect(createGenerator(config).validateConfig(config).errors).toContain(
      "AuditEvent.appendOnly: the foreign key to Workspace uses ON DELETE CASCADE, which changes or removes AuditEvent rows. Use RESTRICT or NO ACTION."
    );
  });
});

/** A decorator factory that does nothing, for every name a stand-in package exports. */
function ignore(): void {
  // A stand-in decorator changes nothing.
}
const noDecorator = () => ignore;

/**
 * Load a generated controller with stand-ins for the packages it imports: each
 * decorator does nothing, and the Nest exceptions carry their HTTP status.
 * The service holds the given repository, and the @Crud base routes record
 * what they would create.
 *
 * @param {string} source - The generated controller.
 * @param {object} repo - The stand-in repository.
 * @returns {object} The controller and the rows passed to its base routes.
 */
const loadController = (source: string, repo: { findOne: (options: unknown) => Promise<unknown> }) => {
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true },
  }).outputText;
  class ConflictException extends Error {
    status = 409;
  }
  class BadRequestException extends Error {
    status = 400;
  }
  const exceptions: Record<string, unknown> = { ConflictException, BadRequestException };
  const stub = new Proxy({}, { get: (_t, name) => exceptions[String(name)] ?? noDecorator });
  const mod = { exports: {} as Record<string, new (service: unknown) => any> };
  // eslint-disable-next-line no-new-func -- runs the transpiled generated controller
  new Function("require", "module", "exports", js)(() => stub, mod, mod.exports);
  const spyService = { repo, createOne: jest.fn(() => []) };
  const controller = new (Object.values(mod.exports)[0])(spyService);
  const created: unknown[] = [];
  controller.createOneBase = async (_req: unknown, dto: unknown) => {
    created.push(dto);
    return spyService.createOne();
  };
  controller.createManyBase = async (_req: unknown, dto: { bulk: unknown[] }) => created.push(...dto.bulk);
  return { controller, created, spyService };
};

describe("[291.13] a create on an appendOnly entity with a generated uuid key", () => {
  const EXISTING = "11111111-1111-4111-8111-111111111111";
  let source: string;
  const lookups: unknown[] = [];
  const repo = {
    findOne: async (options: any) => {
      lookups.push(options);
      if (options.where.id === "not-a-uuid") throw Object.assign(new Error("invalid input syntax for type uuid"), { code: "22P02" });
      return options.where.id === EXISTING ? { id: EXISTING, action: "login" } : null;
    },
  };

  test("the generated controller compiles", async () => {
    const files = await generateAllFrom("typescript", fixture());
    source = controllerOf(files);
    expect(source).toContain("const KEY_FIELDS: string[] = ['id'];");
    expect(compileErrors(files)).toEqual([]);
  });

  test("[291.13] a POST that names the id of an existing row answers 409 and creates nothing", async () => {
    const { controller, created } = loadController(source, repo);
    await expect(controller.create({}, { id: EXISTING, action: "logout" })).rejects.toMatchObject({ status: 409 });
    expect(created).toEqual([]);
    expect(lookups.at(-1)).toEqual({ where: { id: EXISTING }, withDeleted: true });
  });

  test("[291.13] a bulk POST with one row that names an existing id answers 409 and creates nothing", async () => {
    const { controller, created } = loadController(source, repo);
    const bulk = [{ action: "a" }, { id: EXISTING, action: "logout" }];
    await expect(controller.createMany({}, { bulk })).rejects.toMatchObject({ status: 409 });
    expect(created).toEqual([]);
  });

  test("a POST with a new id, with no id, or with an id the column cannot hold is created", async () => {
    const { controller, created } = loadController(source, repo);
    const other = "22222222-2222-4222-8222-222222222222";
    await controller.create({}, { id: other, action: "a" });
    await controller.create({}, { action: "b" });
    await controller.create({}, { id: "not-a-uuid", action: "c" });
    expect(created).toEqual([
      { id: other, action: "a" },
      { action: "b" },
      { id: "not-a-uuid", action: "c" },
    ]);
  });

  test("a POST whose id is an object answers 400", async () => {
    const { controller, created } = loadController(source, repo);
    await expect(controller.create({}, { id: { $ne: null }, action: "a" })).rejects.toMatchObject({ status: 400 });
    expect(created).toEqual([]);
  });

  test("an entity without appendOnly has no key check in its create", async () => {
    const controller = controllerOf(
      await generateAllFrom(
        "typescript",
        withAuditEvent((e) => {
          delete e.appendOnly;
        })
      )
    );
    expect(controller).not.toMatch(/refuseTakenKeys|KEY_FIELDS|ConflictException/);
  });
});

/** The generated entity file of an entity. */
const entityOf = (files: Map<string, string>, name: string) => files.get(`${name}/${name}.entity.ts`)!;

/** The fixture with a Profile that owns a OneToOne to AuditEvent, and AuditEvent appendOnly or not. */
const withProfile = (appendOnly: boolean): ApsorcType => {
  const apsorc = withAuditEvent((e) => {
    e.appendOnly = appendOnly;
  }) as unknown as { entities: unknown[]; relationships: unknown[] };
  apsorc.entities.push({ name: "Profile", fields: [{ name: "bio", type: "text" }] });
  apsorc.relationships.push({ from: "Profile", to: "AuditEvent", type: "OneToOne" });
  return apsorc as unknown as ApsorcType;
};

describe("a relation to an appendOnly entity from another entity", () => {
  test("the OneToMany to an appendOnly entity has persistence false, so a parent save cannot move or orphan its rows", async () => {
    const files = await generateAllFrom("typescript", fixture());
    expect(entityOf(files, "Workspace")).toMatch(
      /@OneToMany\(\s*\(\) => AuditEvent,\s*auditEvent => auditEvent\.workspace,[^)]*{ persistence: false }\s*\)\s*auditEvents: AuditEvent\[]/
    );
    expect(entityOf(files, "Organization")).not.toContain("persistence");
    expect(compileErrors(files)).toEqual([]);
  });

  test("a OneToOne to an appendOnly entity has no cascade, so a save of the owner cannot change its rows", async () => {
    const files = await generateAllFrom("typescript", withProfile(true));
    const profile = entityOf(files, "Profile");
    expect(profile).toMatch(/@OneToOne\(\s*\(type: any\) => AuditEvent,/);
    expect(profile).not.toContain("cascade:");
    expect(compileErrors(files)).toEqual([]);
    expect(entityOf(await generateAllFrom("typescript", withProfile(false)), "Profile")).toContain(
      'cascade: ["insert", "update"],'
    );
  });
});

describe("an appendOnly entity in a Go or Python service", () => {
  test.each(["go", "python"] as const)("[292.1] %s accepts a valid schema", (language) => {
    const { entities, relationshipMap } = parseApsorcV2(fixture());
    const config: GeneratorConfig = {
      language,
      rootFolder: ".",
      apiType: "rest",
      entities,
      relationshipMap,
    };
    expect(createGenerator(config).validateConfig(config).errors).toEqual([]);
  });

  test("[292.2] Python keeps reads and inserts and omits writes in its router, services and schemas", async () => {
    const files = await generateAllFrom("python", fixture());
    const route = files.get("routers/auditevent.py")!;
    const service = files.get("services/auditevent.py")!;
    const schema = files.get("schemas/auditevent.py")!;
    expect(route.match(/@router\.get\(/g)).toHaveLength(2);
    expect(route.match(/@router\.post\(/g)).toHaveLength(2);
    expect(route).not.toMatch(/@router\.(patch|put|delete)\(/);
    expect(service).toContain("self.db.add(item)");
    expect(service).toContain("self.db.add_all(items)");
    expect(service).not.toMatch(/async def (update_one|replace_one|delete_one)\(/);
    expect(schema).not.toMatch(/class AuditEvent(Update|Replace)/);
    expect(files.get("routers/workspace.py")).toMatch(/@router\.delete\(/);
  });

  test("[292.3] Go keeps reads and inserts and omits writes in its handlers, services and DTOs", async () => {
    const files = await generateAllFrom("go", fixture());
    const handler = files.get("handlers/audit_event.go")!;
    const service = files.get("services/audit_event.go")!;
    const dto = files.get("dto/audit_event.go")!;
    expect(handler.match(/group\.GET\(/g)).toHaveLength(2);
    expect(handler).toContain('group.POST("", h.Create)');
    expect(handler).not.toMatch(/group\.(PATCH|PUT|DELETE)\(|Handler\) (Update|Delete)\(/);
    expect(service).toContain(".Create(&item)");
    expect(service).not.toMatch(/Service\) (Update|Delete)\(/);
    expect(dto).not.toContain("type AuditEventUpdate struct");
    expect(files.get("handlers/workspace.go")).toMatch(/group\.DELETE\(/);
  });

  test("[292.4] the Python and Go MCP surfaces list read and create tools only for append-only entities", async () => {
    const python = await generateAllFrom("python", fixture());
    const go = await generateAllFrom("go", fixture());
    for (const output of [python.get("routers/auditevent.py"), go.get("routes/mcp.go")]) {
      expect(output).toContain("list_audit_events");
      expect(output).toContain("get_audit_event");
      expect(output).toContain("create_audit_event");
      expect(output).not.toMatch(/(update|delete)_audit_event/);
    }
  });

  test("[292.5] the Python and Go GraphQL surfaces omit update and delete mutations", async () => {
    const python = await generateAllFrom("python", fixture(), { apiType: "graphql" });
    const go = await generateAllFrom("go", fixture(), { apiType: "graphql" });
    for (const schema of [python.get("graphql_api.py"), go.get("gqlapi/schema.go")]) {
      expect(schema).toContain("createAuditEvent");
      expect(schema).not.toMatch(/(update|delete)AuditEvent|AuditEventUpdateInput/);
      expect(schema).toContain("updateWorkspace");
      expect(schema).toContain("deleteWorkspace");
    }
  });
});

/**
 * Load the generated guard with package substitutes.
 * @param {GeneratedFile[]} files - The generated guard files.
 * @param {unknown} metadata - The entity metadata.
 * @param {unknown} repo - The repository substitute.
 * @returns {object} The guard instance.
 */
const loadScopeGuard = (files: GeneratedFile[], metadata: unknown, repo: unknown) => {
  const source = restGuardSources(files, "scope.guard");
  const js = ts.transpileModule(source.guard, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true },
  }).outputText;
  const stub = new Proxy({}, { get: () => noDecorator });
  const request = loadRestRequest(source.request);
  const mod = { exports: {} as Record<string, any> };
  // eslint-disable-next-line no-new-func -- execute the generated guard
  new Function("require", "module", "exports", js)((name: string) => name === "./request" ? request : stub, mod, mod.exports);
  return new mod.exports.ScopeGuard({ getAllAndOverride: () => false }, repo, {
    getMetadata: () => metadata,
    getRepository: () => repo,
  });
};

describe("[291.15] a signed-in user's create passes through ScopeGuard before the controller", () => {
  const requests = ["uuid", "serial", "bigserial"].flatMap((keyType) =>
    [false, true].map((bulk) => ({ keyType, bulk }))
  );
  test.each(requests)(
    "[291.15] $keyType key returns 409 for a signed-in user's create (bulk: $bulk)",
    async ({ keyType, bulk }) => {
      const apsorc = withAuditEvent((e) => {
        e.scopeBy = "workspaceId";
        e.primaryKeyType = keyType;
      });
      const { entities, relationshipMap } = parseApsorcV2(apsorc);
      const auth = { provider: "better-auth", url: "https://app.example.com/api/auth" } as const;
      const generator = new TypeScriptGenerator({
        language: "typescript",
        rootFolder: ".",
        apiType: "rest",
        entities,
        relationshipMap,
        auth,
      });
      const entity = entities.find((e) => e.name === "AuditEvent")!;
      const [file] = await generator.generateController({
        entity,
        relationships: relationshipMap.AuditEvent,
        allEntities: entities,
        apiType: "rest",
        relationshipMap,
        auth,
      });
      const guards = await generator.generateGuards(entities, auth, relationshipMap);
      const existing = {
        id: keyType === "uuid" ? "11111111-1111-4111-8111-111111111111" : 1,
        action: "login",
        workspaceId: "workspace-a",
      };
      const repo = { findOne: jest.fn(async () => ({ ...existing })) };
      const metadata = { primaryColumns: [{ propertyName: "id", isGenerated: true }], relations: [] };
      const guard = loadScopeGuard(guards, metadata, repo);
      const body = bulk
        ? { bulk: [{ action: "new" }, { id: existing.id, action: "logout" }] }
        : { id: existing.id, action: "logout" };
      const request = {
        method: "POST",
        path: `/AuditEvents${bulk ? "/bulk" : ""}`,
        body,
        auth: { workspaceId: "workspace-a", roles: [] },
      };
      const context = {
        getHandler: () => ({}),
        getClass: () => ({}),
        switchToHttp: () => ({ getRequest: () => request }),
      };
      const { controller, created } = loadController(file.content, repo);
      const create = async () => {
        await guard.canActivate(context);
        return bulk ? controller.createMany({}, body) : controller.create({}, body);
      };
      await expect(create()).rejects.toMatchObject({ status: 409 });
      expect(created).toEqual([]);
      expect(repo.findOne).toHaveBeenLastCalledWith({ where: { id: existing.id }, withDeleted: true });
      expect(existing.action).toBe("login");
    }
  );
});

test("[291.13] the generated create spec waits for the service call", async () => {
  const files = await generateAllFrom("typescript", fixture());
  const source = files.get("AuditEvent/AuditEvent.controller.spec.ts")!;
  const ast = ts.createSourceFile("spec.ts", source, ts.ScriptTarget.Latest, true);
  let callback: ts.Expression | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(ast) === "it" &&
      node.arguments[0]?.getText(ast).includes(" create method")
    )
      callback = node.arguments[1];
    ts.forEachChild(node, visit);
  };
  visit(ast);
  expect(callback).toBeDefined();
  const js = ts.transpileModule(`const run = ${callback!.getText(ast)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const { controller, spyService } = loadController(controllerOf(files), { findOne: async () => null });
  // eslint-disable-next-line no-new-func -- execute the generated test callback
  await new Function("controller", "spyService", "baseRequest", "AuditEvent", "expect", `${js}; return run();`)(
    controller,
    spyService,
    {},
    class {},
    expect
  );
  expect(spyService.createOne).toHaveBeenCalledTimes(1);
});

/** Every generated file under a new folder, so a child process can run them. */
const writeFiles = (files: Map<string, string>): string => {
  // The real path: jest matches tests by it (/private/var on macOS).
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apso-append-only-spec-")));
  for (const [file, content] of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  return dir;
};

/**
 * Stand-ins for the packages a generated controller spec imports. A decorator
 * does nothing, except @Crud, which adds each base route it does not exclude
 * as @apso/crud does: the route calls the same method of the service. The
 * testing module builds the controller with the last provider of the service.
 */
const PACKAGE_STANDIN = `
const noop = () => undefined;
function Standin() { if (new.target) return; return noop; }
class ConflictException extends Error { constructor(m) { super(m); this.status = 409; } }
class BadRequestException extends Error { constructor(m) { super(m); this.status = 400; } }
const BASES = { getManyBase: "getMany", getOneBase: "getOne", createOneBase: "createOne",
  createManyBase: "createMany", updateOneBase: "updateOne", replaceOneBase: "replaceOne",
  deleteOneBase: "deleteOne", recoverOneBase: "recoverOne" };
const Crud = (options) => (target) => {
  const exclude = (options && options.routes && options.routes.exclude) || [];
  for (const [base, method] of Object.entries(BASES))
    if (!exclude.includes(base))
      target.prototype[base] = function (req, dto) { return this.service[method](req, dto); };
};
const Test = {
  createTestingModule: ({ controllers, providers }) => ({
    compile: async () => {
      const instances = new Map();
      let service;
      for (const p of providers) {
        const token = typeof p === "function" ? p : p.provide;
        service = typeof p === "function" ? new p() : p.useFactory();
        instances.set(token, service);
      }
      for (const c of controllers) instances.set(c, new c(service));
      return { get: (token) => instances.get(token) };
    },
  }),
};
const named = { Crud, Test, ConflictException, BadRequestException };
module.exports = new Proxy({}, {
  get: (_t, name) => (name === "__esModule" ? true : name in named ? named[name] : Standin),
});
`;

/**
 * Run one generated spec file with jest in a child process.
 * @param {Map<string, string>} files - The generated files.
 * @param {string} spec - The path of the spec among them.
 * @returns {object} The exit status and the output of jest.
 */
const runGeneratedSpec = (files: Map<string, string>, spec: string) => {
  const dir = writeFiles(files);
  const standin = path.join(dir, "package-standin.js");
  fs.writeFileSync(standin, PACKAGE_STANDIN);
  const repo = path.join(__dirname, "..", "..", "..");
  const config = {
    rootDir: dir,
    testMatch: [path.join(dir, spec)],
    transform: {
      "^.+\\.ts$": [
        require.resolve("ts-jest", { paths: [repo] }),
        {
          isolatedModules: true,
          tsconfig: { experimentalDecorators: true, target: "ES2020", module: "commonjs", esModuleInterop: true },
        },
      ],
    },
    // Every package the generated code imports resolves to the stand-in.
    moduleNameMapper: Object.fromEntries(
      [...files.values()]
        .flatMap((content) => [...content.matchAll(FROM_PACKAGE)].map((m) => m[1]))
        .map((name) => [`^${name.replace(/[$()*+./?[\\\]^{|}-]/g, "\\$&")}$`, standin])
    ),
  };
  const result = spawnSync(
    process.execPath,
    [path.join(repo, "node_modules", "jest", "bin", "jest.js"), "--ci", "--config", JSON.stringify(config)],
    { cwd: dir, encoding: "utf8", env: { ...process.env, JEST_WORKER_ID: "" } }
  );
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
};

test("[291.3] the generated AuditEvent.controller.spec.ts passes with jest", async () => {
  const files = await generateAllFrom("typescript", fixture());
  const run = runGeneratedSpec(files, "AuditEvent/AuditEvent.controller.spec.ts");
  expect(run.output).toMatch(/Tests:\s+3 passed, 3 total/);
  expect(run.status).toBe(0);
}, 120_000);

/** Workspace with a OneToMany and a OneToOne to AuditEvent, appendOnly or not. */
const withWorkspaceRelations = (appendOnly: boolean): ApsorcType =>
  ({
    version: 2,
    rootFolder: "src",
    language: "typescript",
    apiType: "Rest",
    entities: [
      { name: "Workspace", created_at: true, fields: [{ name: "name", type: "text" }] },
      { name: "AuditEvent", created_at: true, appendOnly, fields: [{ name: "action", type: "text" }] },
    ],
    relationships: [
      { from: "Workspace", to: "AuditEvent", type: "OneToMany" },
      { from: "Workspace", to: "AuditEvent", type: "OneToOne", to_name: "lastEvent" },
    ],
  } as unknown as ApsorcType);

/** The decorator call of the relation of a kind in an entity file, up to its property. */
const relationOf = (entity: string, kind: string): string => {
  const start = entity.indexOf(`@${kind}(`);
  return start < 0 ? "" : entity.slice(start, entity.indexOf(";", start));
};

describe("[291.18] a relation that targets an appendOnly entity", () => {
  test("[291.18] the OneToMany has persistence false and the OneToOne has no cascade", async () => {
    const files = await generateAllFrom("typescript", withWorkspaceRelations(true));
    const workspace = entityOf(files, "Workspace");
    expect(relationOf(workspace, "OneToMany")).toMatch(/\(\) => AuditEvent,[\S\s]*{ persistence: false }/);
    expect(relationOf(workspace, "OneToOne")).toMatch(/AuditEvent/);
    expect(relationOf(workspace, "OneToOne")).not.toContain("cascade:");
    expect(compileErrors(files)).toEqual([]);
  });

  test("[291.18] the relations to an entity that is not appendOnly are unchanged", async () => {
    const workspace = entityOf(await generateAllFrom("typescript", withWorkspaceRelations(false)), "Workspace");
    expect(relationOf(workspace, "OneToMany")).not.toContain("persistence");
    expect(relationOf(workspace, "OneToOne")).toContain('cascade: ["insert", "update"],');
  });
});

test("[291.19] generate refuses a foreignKeys entry with ON DELETE CASCADE", () => {
  const { entities, relationshipMap } = parseApsorcV2(
    withAuditEvent((e) => {
      e.foreignKeys = [{ name: "audit_event_org_fk", column: "workspaceId", to: "Organization", onDelete: "CASCADE" }];
    })
  );
  const config: GeneratorConfig = { language: "typescript", rootFolder: ".", apiType: "rest", entities, relationshipMap };
  expect(createGenerator(config).validateConfig(config).errors).toContain(
    "AuditEvent.appendOnly: the foreign key to Organization uses ON DELETE CASCADE, which changes or removes AuditEvent rows. Use RESTRICT or NO ACTION."
  );
});
