import "reflect-metadata";
import { afterAll, beforeAll, describe, expect, jest, test } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import ts from "typescript";
import { UnknownElementException } from "@nestjs/core/errors/exceptions/unknown-element.exception";
import { DataSource, EntitySchema } from "typeorm";
import { PGliteDriver } from "typeorm-pglite";
import Generate from "../../../src/commands/generate";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";
import { AuthConfig, Entity } from "../../../src/lib/types";

const auth = { provider: "jwt", jwt: { issuer: "https://test.example" }, claims: { organizationId: "organization_id" } } as AuthConfig;
const visit: Entity = {
  name: "Visit",
  scopeBy: ["organizationId", "facilityId"],
  fields: [
    { name: "organizationId", type: "text" },
    { name: "facilityId", type: "text" },
  ],
};
const entity = new EntitySchema({
  name: "Visit",
  columns: {
    id: { type: String, primary: true },
    organizationId: { type: String },
    facilityId: { type: String },
  },
});

type Auth = { userId: string; workspaceId?: string; roles: string[]; serviceId?: string };
type RequestFixture = {
  auth: Auth;
  scope: { facilityId: string[] };
  method: string;
  path: string;
  params: Record<string, string>;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
};
type Resolver = (caller: Readonly<Auth>) => unknown;

const facilitiesFor = (caller: Readonly<Auth>) => ({ facilityId: caller.userId === "member" ? ["b"] : [] });

const request = (overrides: Partial<RequestFixture> = {}): RequestFixture => ({
  auth: { userId: "member", workspaceId: "one", roles: ["member"] },
  scope: { facilityId: ["a", "b"] },
  method: "GET",
  path: "/Visits",
  params: {},
  ...overrides,
});

function moduleOf(source: string, imports: Record<string, unknown>): any {
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true },
  }).outputText;
  const mod = { exports: {} };
  // eslint-disable-next-line no-new-func
  new Function("require", "exports", js)((name: string) => imports[name] ?? require(name), mod.exports);
  return mod.exports;
}

describe("scope context resolver (cli#294)", () => {
  let dataSource: DataSource;
  let guards: any;
  let repo: any;
  let requestContext: any;

  beforeAll(async () => {
    const generator = new TypeScriptGenerator({
      language: "typescript", rootFolder: "src", apiType: "rest", entities: [visit], relationshipMap: {}, auth,
    });
    const generated = await generator.generateGuards([visit], auth, {});
    const files = new Map(generated.map((file) => [file.path, file.content]));
    const imports = { "../Visit/Visit.entity": { Visit: entity } };
    guards = moduleOf(files.get("guards/scope.guard.ts")!, {
      ...imports,
      "./auth.guard": { IS_PUBLIC_KEY: "isPublic", Public: jest.fn() },
      "./request": moduleOf(files.get("guards/request.ts")!, {}),
    });
    requestContext = moduleOf(files.get("guards/request-context.ts")!, {}).RequestContext;
    const { VisitScopedRepository } = moduleOf(files.get("guards/scoped-repository.ts")!, {
      ...imports,
      "./scope.guard": guards,
      "./request-context": { RequestContext: requestContext },
    });
    dataSource = new DataSource({
      type: "postgres", driver: new PGliteDriver().driver, synchronize: true, entities: [entity],
    });
    await dataSource.initialize();
    await dataSource.getRepository(entity).insert([
      { id: "row-a", facilityId: "a", organizationId: "one" },
      { id: "row-b", facilityId: "b", organizationId: "one" },
    ]);
    repo = new VisitScopedRepository(dataSource.getRepository(entity));
  }, 30_000);

  afterAll(async () => {
    if (dataSource?.isInitialized) await dataSource.destroy();
  });

  function activate(resolver?: Resolver, custom = false) {
    const reflector = {
      getAllAndOverride: (key: string) => custom && key === guards.SCOPED_ENTITY ? { route: "visits", key: { id: "id" } } : undefined,
    };
    const moduleRef = {
      get: () => {
        if (!resolver) throw new UnknownElementException();
        return [{ resolve: resolver }];
      },
    };
    const guard = new guards.ScopeGuard(reflector, dataSource.getRepository(entity), dataSource, moduleRef);
    guard.onModuleInit();
    return (req: RequestFixture) => guard.canActivate({
      getHandler: jest.fn(),
      getClass: jest.fn(),
      switchToHttp: () => ({ getRequest: () => req }),
    }) as Promise<boolean>;
  }

  const rowsFor = (req: RequestFixture, options?: object) => requestContext.run(req, async () => {
    const rows: { id: string }[] = await repo.find(options);
    return rows.map((row) => row.id).sort();
  }) as Promise<string[]>;

  test("[294.1] custom routes and scoped repositories share the narrowed scope", async () => {
    const list = request();
    const custom = request({ path: "/reports/visit-list" });
    await expect(activate(facilitiesFor)(list)).resolves.toBe(true);
    await expect(activate(facilitiesFor, true)(custom)).resolves.toBe(true);
    expect(guards.scopeValue(list, "facilityId")).toEqual(["b"]);
    expect(guards.scopeValue(custom, "organizationId")).toBe("one");
    await expect(rowsFor(custom)).resolves.toEqual(["row-b"]);
  });

  test("[294.2] no registered resolver keeps the existing scope", async () => {
    const req = request();
    await expect(activate()(req)).resolves.toBe(true);
    await expect(rowsFor(req)).resolves.toEqual(["row-a", "row-b"]);
  });

  test("[294.3] generate keeps the extension file unchanged", async () => {
    const cwd = process.cwd();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-resolver-extension-"));
    const extension = path.join(dir, "src", "extensions", "scope-resolver.ts");
    const contents = "export const registry = { facilityId: ['b'] };\n";
    try {
      fs.mkdirSync(path.dirname(extension), { recursive: true });
      fs.writeFileSync(extension, contents);
      fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify({
        version: 2, rootFolder: "src", language: "typescript", entities: [visit], relationships: [], auth,
      }));
      process.chdir(dir);
      jest.spyOn(console, "log").mockImplementation(jest.fn());
      await Generate.run(["--skip-format"]);
      expect(fs.readFileSync(extension, "utf8")).toBe(contents);
    } finally {
      process.chdir(cwd);
      jest.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("[294.4] resolver errors return 403 before the guard reads a row", async () => {
    const req = request({ path: "/Visits/row-a", params: { id: "row-a" } });
    const query = jest.spyOn(dataSource.getRepository(entity), "findOne");
    try {
      const rejected = activate(() => {
        throw new Error("Unavailable");
      });
      await expect(rejected(req)).rejects.toMatchObject({
        status: 403,
        message: "The caller's scope could not be resolved",
      });
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
  });

  test("[294.5] additional resolver values and query filters keep the intersection", async () => {
    const req = request({ query: { facilityId: "in.(a,b)" } });
    await expect(activate(() => ({ facilityId: ["b", "other"], organizationId: ["one", "two"] }))(req)).resolves.toBe(true);
    expect(guards.scopeValue(req, "organizationId")).toBe("one");
    expect(guards.scopeValue(req, "facilityId")).toEqual(["b"]);
    await expect(rowsFor(req, { where: { facilityId: "a" } })).resolves.toEqual([]);
    await expect(rowsFor(req)).resolves.toEqual(["row-b"]);
  });

  test("[294.6] a write cannot use a facility excluded by the resolver", async () => {
    const req = request({ method: "POST", body: { facilityId: "a" } });
    await expect(activate(() => ({ facilityId: ["b"] }))(req)).rejects.toMatchObject({ status: 403 });
  });

  test("[294.7] an empty narrowed scope yields no rows and refuses writes", async () => {
    const handle = activate(() => ({ facilityId: [] }));
    const read = request();
    await expect(handle(read)).resolves.toBe(true);
    await expect(rowsFor(read)).resolves.toEqual([]);
    await expect(handle(request({ method: "POST", body: { facilityId: "a" } }))).rejects.toMatchObject({ status: 403 });
  });

  test("[294.8] service callers skip the resolver", async () => {
    const resolve = jest.fn(() => ({ facilityId: [] }));
    const req = request({ auth: { userId: "service", serviceId: "key", roles: [] } });
    await expect(activate(resolve)(req)).resolves.toBe(true);
    expect(resolve).not.toHaveBeenCalled();
    await expect(rowsFor(req)).resolves.toEqual(["row-a", "row-b"]);
  });

  test("[294.9] checks on the same request reuse one resolver promise", async () => {
    const resolve = jest.fn(async () => ({ facilityId: ["b"] }));
    const handle = activate(resolve);
    const req = request();
    await expect(Promise.all([handle(req), handle(req)])).resolves.toEqual([true, true]);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(guards.scopeValue(req, "facilityId")).toEqual(["b"]);
  });

  test("[294.10] a resolver cannot supply a missing tenant", async () => {
    const req = request({ auth: { userId: "member", roles: [] } });
    await expect(activate(() => ({ organizationId: "one" }))(req)).rejects.toMatchObject({
      status: 403,
      message: "No tenant in the auth context",
    });
  });
});
