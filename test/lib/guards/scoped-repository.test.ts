/* eslint-disable no-await-in-loop -- the reads share one database and query log */
import "reflect-metadata";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
import { DataSource, In as inOperator, Not as notOperator } from "typeorm";
import { PGliteDriver } from "typeorm-pglite";
import { parseApsorcV2 } from "../../../src/lib/apsorc-parser";
import { TypeScriptGenerator } from "../../../src/lib/generators/typescript";

// jose is an ES module and only checks real tokens, which no test here sends.
jest.mock("jose", () => ({
  createRemoteJWKSet: jest.fn(),
  decodeJwt: jest.fn(),
  jwtVerify: jest.fn(),
}));

const COMPILE_TIMEOUT = 120_000;
const AUTH: any = { provider: "jwt", jwt: { issuer: "https://example.test" } };
const text = (name: string) => ({ name, type: "text" });
const PROJECT = {
  name: "Project",
  scopeBy: "organizationId",
  scopeOptions: { bypassRoles: ["admin"] },
  fields: [text("organizationId"), text("title")],
};
const MAIN = {
  entities: [
    PROJECT,
    {
      name: "Task",
      scopeBy: ["project.organizationId", "userId"],
      fields: [text("userId")],
    },
    {
      name: "Comment",
      scopeBy: ["task.project.organizationId", "task.userId"],
      fields: [],
    },
    {
      name: "Visit",
      scopeBy: ["organizationId", "facilityId"],
      fields: [text("organizationId"), text("facilityId")],
    },
    { name: "VisitComment", scopeBy: "visit.facilityId", fields: [] },
    { name: "Country", fields: [] },
  ],
  parents: { Task: "Project", Comment: "Task", VisitComment: "Visit" },
};

const slotSchema = (type: string) => ({
  entities: [
    { name: "Visit", scopeBy: "slot", fields: [{ name: "slot", type }] },
  ],
});

/** An extension as a developer writes it, with a local guard for sign-in. */
const EXTENSION = `
import { CanActivate, Controller, ExecutionContext, Get, Injectable, Module, Param, Query, UseGuards } from '@nestjs/common';
import { GuardsModule, ProjectScopedRepository, Public, SkipScopeCheck } from './guards';

@Injectable()
export class LocalAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const tenant = request.headers['x-tenant'];
    if (tenant) request.auth = { organizationId: tenant, userId: 'user-a', roles: [] };
    return true;
  }
}

@Controller('extension')
@UseGuards(LocalAuthGuard)
export class ExtensionController {
  constructor(private readonly projects: ProjectScopedRepository) {}

  @Get('plain/:read')
  async plain(@Param('read') read: string, @Query('delay') delay?: string) {
    await new Promise((resolve) => setTimeout(resolve, Number(delay ?? 0)));
    return this.read(read);
  }

  @Public()
  @Get('public/:read')
  publicRoute(@Param('read') read: string) {
    return this.read(read);
  }

  @SkipScopeCheck()
  @Get('skip/:read')
  skipRoute(@Param('read') read: string) {
    return this.read(read);
  }

  private async read(read: string) {
    if (read === 'findOne') return { value: await this.projects.findOne({ where: {} }) };
    if (read === 'count') return { value: await this.projects.count() };
    return { value: await this.projects.find() };
  }
}

@Module({ imports: [GuardsModule], controllers: [ExtensionController] })
export class ExtensionModule {}
`;

/** Type-check the generated repository's read and write contract. */
const API_CHECK = `
import { DeleteResult, Repository, UpdateResult } from 'typeorm';
import { ProjectScopedRepository } from './guards';
import { Project } from './Project/Project.entity';

declare const repo: ProjectScopedRepository;
export const rows: Promise<Project[]> = repo.find();
export const row: Promise<Project | null> = repo.findOne({ where: { id: 'a1' } });
export const total: Promise<number> = repo.count();
export const raw: Repository<Project> = repo.unscoped();
export const saved: Promise<Project> = repo.save({ title: 'draft' });
export const updated: Promise<UpdateResult> = repo.update({ id: 'a1' }, { title: 'new' });
export const removed: Promise<DeleteResult> = repo.delete({ id: 'a1' });
// @ts-expect-error a bare query builder is not part of the scoped API
repo.createQueryBuilder();
`;

const COMPILER_OPTIONS: ts.CompilerOptions = {
  module: ts.ModuleKind.CommonJS,
  target: ts.ScriptTarget.ES2020,
  experimentalDecorators: true,
  emitDecoratorMetadata: true,
  esModuleInterop: true,
};

fs.mkdirSync(path.join(process.cwd(), "tmp"), { recursive: true });
const root = fs.mkdtempSync(path.join(process.cwd(), "tmp", "scoped-"));

/** A TypeORM entity for a schema entity, in its own table per variant. */
function entitySource(variant: string, entity: any, parent?: string): string {
  const columns = entity.fields.map(
    (field: any) => `  @Column({ type: '${field.type}' }) ${field.name}: ${field.type === "text" ? "string" : "number"};`
  );
  const key = parent && parent[0].toLowerCase() + parent.slice(1);
  return [
    "import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';",
    parent && `import { ${parent} } from '../${parent}/${parent}.entity';`,
    `@Entity('${variant}_${entity.name.toLowerCase()}')`,
    `export class ${entity.name} {`,
    "  @PrimaryColumn({ type: 'text' }) id: string;",
    ...columns,
    parent && `  @Column({ type: 'text' }) ${key}Id: string;`,
    parent &&
      `  @ManyToOne(() => ${parent}) @JoinColumn({ name: '${key}Id' }) ${key}: ${parent};`,
    "}",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Renders the guards of one schema into its own directory, ready to load. */
async function render(
  variant: string,
  schema: { entities: any[]; parents?: Record<string, string> },
  auth?: any,
  extra: Record<string, string> = {}
) {
  const parents = schema.parents ?? {};
  const { entities, relationshipMap } = parseApsorcV2({
    version: 2,
    rootFolder: "src",
    apiType: "Rest",
    entities: schema.entities,
    relationships: Object.entries(parents).map(([from, to]) => ({
      from,
      to,
      type: "ManyToOne",
    })),
  } as any);
  const generator = new TypeScriptGenerator({
    rootFolder: root,
    entities,
    relationshipMap,
    apiType: "rest",
    language: "typescript",
    auth,
  } as any);
  const files = await generator.generateGuards(entities, auth, relationshipMap);
  const sources: Record<string, string> = { ...extra };
  for (const file of files) sources[file.path] = file.content;
  for (const entity of schema.entities)
    sources[`${entity.name}/${entity.name}.entity.ts`] = entitySource(
      variant,
      entity,
      parents[entity.name]
    );
  // Jest would load a .ts file in place of the .js beside it, so they are apart.
  const dir = path.join(root, variant, "src");
  const built = path.join(root, variant, "js");
  const emit = (dest: string, content: string) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  };
  for (const [name, source] of Object.entries(sources)) {
    emit(path.join(dir, name), source);
    emit(
      path.join(built, name.replace(/\.ts$/, ".js")),
      ts.transpileModule(source, { compilerOptions: COMPILER_OPTIONS })
        .outputText
    );
  }
  const load = (name: string) => require(path.join(built, name + ".js"));
  return {
    dir,
    files,
    load,
    guards: load("guards/index"),
    entity: (name: string) => load(`${name}/${name}.entity`)[name],
    entities: schema.entities.map(
      ({ name }) => load(`${name}/${name}.entity`)[name]
    ),
  };
}
type Variant = Awaited<ReturnType<typeof render>>;

let main: Variant;
let noAuth: Variant;
let tenant: Variant;
let integer: Variant;
let decimal: Variant;
let db: DataSource;
let server: any;
let url: string;
let compileErrors: string | undefined;
const queries: string[] = [];

/** The generated provider of an entity over the seeded database. */
const provider = (name: string, variant = main) =>
  new variant.guards[name + "ScopedRepository"](
    db.getRepository(variant.entity(name))
  );
const run = (request: any, action: () => any, variant = main): Promise<any> =>
  variant.guards.RequestContext.run(request, async () => action());
const caller = (organizationId = "A") => ({
  auth: { organizationId, userId: "user-a", roles: ["member"] },
});
const visitor = (facilityId: any, organizationId = "1") => ({
  facilityId,
  auth: { organizationId, userId: "user-a", roles: [] },
});
const ids = (rows: any[]) => rows.map((row) => row.id).sort();
const reads = (repo: any, options: any = {}): Array<() => any> => [
  () => repo.find({ ...options }),
  () => repo.findOne({ where: {}, ...options }),
  () => repo.count({ ...options }),
];

/** Each read must fail with this error name and send no SQL. */
async function refusesReads(
  repo: any,
  error: string,
  request?: any,
  options: any = {}
) {
  queries.length = 0;
  for (const read of reads(repo, options)) {
    const attempt = request
      ? run(request, read)
      : Promise.resolve().then(() => read());
    await expect(attempt).rejects.toHaveProperty("name", error);
  }
  expect(queries).toEqual([]);
}

/** Type-checks both sign-in variants in one program, once. */
function typeErrors(): string {
  if (compileErrors === undefined) {
    const program = ts.createProgram(
      [
        path.join(main.dir, "check.ts"),
        path.join(main.dir, "extension.ts"),
        path.join(noAuth.dir, "check.ts"),
      ],
      { ...COMPILER_OPTIONS, noEmit: true, skipLibCheck: true, types: ["node"] }
    );
    compileErrors = ts.formatDiagnostics(ts.getPreEmitDiagnostics(program), {
      getCurrentDirectory: () => root,
      getCanonicalFileName: (name) => name,
      getNewLine: () => "\n",
    });
  }
  return compileErrors;
}

async function get(route: string, tenantId?: string) {
  const response = await fetch(`${url}/extension/${route}`, {
    headers: tenantId ? { "x-tenant": tenantId } : {},
  });
  const body = (await response.json()) as any;
  return { status: response.status, value: body.value };
}

describe("generated scoped repositories", () => {
  beforeAll(async () => {
    main = await render("main", MAIN, AUTH, {
      "extension.ts": EXTENSION,
      "check.ts": API_CHECK,
    });
    noAuth = await render("noauth", { entities: [PROJECT] }, undefined, {
      "check.ts": API_CHECK,
    });
    tenant = await render(
      "tenant",
      {
        entities: [
          { name: "Project", scopeBy: "tenantId", fields: [text("tenantId")] },
        ],
      },
      AUTH
    );
    integer = await render("integer", slotSchema("integer"), AUTH);
    decimal = await render("decimal", slotSchema("decimal"), AUTH);

    db = new DataSource({
      type: "postgres",
      driver: new PGliteDriver().driver,
      synchronize: true,
      entities: [main, noAuth, tenant, integer, decimal].flatMap(
        (variant) => variant.entities
      ),
      logging: ["query"],
      logger: {
        logQuery: (query: string) => queries.push(query),
        logQueryError: () => 0,
        logQuerySlow: () => 0,
        logSchemaBuild: () => 0,
        logMigration: () => 0,
        log: () => 0,
      },
    } as any);
    await db.initialize();

    const save = (variant: Variant, name: string, rows: any[]) =>
      db.getRepository(variant.entity(name)).save(rows);
    const projects = [
      { id: "a1", organizationId: "A", title: "alpha" },
      { id: "b1", organizationId: "B", title: "beta" },
    ];
    await save(main, "Project", projects);
    await save(noAuth, "Project", projects);
    await save(tenant, "Project", [
      { id: "a1", tenantId: "A" },
      { id: "b1", tenantId: "B" },
    ]);
    await save(main, "Task", [
      { id: "t1", userId: "user-a", projectId: "a1" },
      { id: "t2", userId: "user-b", projectId: "a1" },
      { id: "t3", userId: "user-a", projectId: "b1" },
    ]);
    await save(main, "Comment", [
      { id: "c1", taskId: "t1" },
      { id: "c2", taskId: "t2" },
      { id: "c3", taskId: "t3" },
    ]);
    await save(main, "Visit", [
      { id: "v1", organizationId: "1", facilityId: "f1" },
      { id: "v2", organizationId: "1", facilityId: "f2" },
      { id: "v3", organizationId: "1", facilityId: "f3" },
      { id: "v4", organizationId: "2", facilityId: "f1" },
    ]);
    await save(main, "VisitComment", [{ id: "vc1", visitId: "v1" }]);
    await save(integer, "Visit", [
      { id: "v1", slot: 1 },
      { id: "v2", slot: 3 },
    ]);
    await save(decimal, "Visit", [{ id: "v1", slot: 1 }]);

    // The generated module, middleware and guards run as they are. Only the
    // token check is replaced: the extension's local guard signs callers in.
    main.load("guards/auth.guard").AuthGuard.prototype.canActivate = () => true;
    jest.spyOn(console, "log").mockImplementation(() => 0);
    const { NestFactory } = require("@nestjs/core");
    const { getDataSourceToken } = require("@nestjs/typeorm");
    class DatabaseModule {}
    class AppModule {}
    server = await NestFactory.create(
      {
        module: AppModule,
        imports: [
          {
            module: DatabaseModule,
            global: true,
            providers: [{ provide: getDataSourceToken(), useValue: db }],
            exports: [getDataSourceToken()],
          },
          main.load("extension").ExtensionModule,
        ],
      },
      { logger: false }
    );
    await server.listen(0, "127.0.0.1");
    url = await server.getUrl();
  }, COMPILE_TIMEOUT);

  afterAll(async () => {
    if (server) await server.close();
    if (db?.isInitialized) await db.destroy();
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    queries.length = 0;
  });

  test("[382.1] find returns the rows of the caller's tenant", async () => {
    const rows = await run(caller(), () => provider("Project").find());
    expect(ids(rows)).toEqual(["a1"]);
  });

  test("[382.2] count counts the rows of the caller's tenant", async () => {
    const repository = db.getRepository(main.entity("Project"));
    await repository.save({ id: "b2", organizationId: "B", title: "gamma" });
    try {
      expect(await run(caller(), () => provider("Project").count())).toBe(1);
      expect(await run(caller("B"), () => provider("Project").count())).toBe(2);
    } finally {
      await repository.delete("b2");
    }
  });

  test("[382.3] findOne returns null for another tenant's row", async () => {
    const repo = provider("Project");
    const options = { where: { id: "b1" } };
    expect(await run(caller(), () => repo.findOne(options))).toBeNull();
    expect(await run(caller("B"), () => repo.findOne(options))).toHaveProperty(
      "id",
      "b1"
    );
  });

  test("[382.4] every read throws with no request context", async () => {
    await refusesReads(provider("Project"), "ForbiddenException");
  });

  test("[382.5] every read throws for a caller with no tenant", async () => {
    await refusesReads(provider("Project"), "ForbiddenException", {
      auth: { userId: "user-a", roles: ["member"] },
    });
  });

  test("[382.6] unscoped returns the underlying repository", async () => {
    const repository = db.getRepository(main.entity("Project"));
    const scoped = new main.guards.ProjectScopedRepository(repository);
    expect(await run(caller(), () => scoped.unscoped() === repository)).toBe(
      true
    );
    expect(scoped.unscoped() === repository).toBe(true);
    expect(ids(await scoped.unscoped().find())).toEqual(["a1", "b1"]);
  });

  test("[382.7] a service caller reads every tenant", async () => {
    const repo = provider("Project");
    await run({ auth: { serviceId: "service-1" } }, async () => {
      expect(ids(await repo.find())).toEqual(["a1", "b1"]);
      for (const id of ["a1", "b1"])
        expect(await repo.findOne({ where: { id } })).toHaveProperty("id", id);
      expect(await repo.count()).toBe(2);
    });
  });

  test("[382.8] a bypass role reads every tenant", async () => {
    const repo = provider("Project");
    await run({ auth: { roles: ["admin"] } }, async () => {
      expect(ids(await repo.find())).toEqual(["a1", "b1"]);
      for (const id of ["a1", "b1"])
        expect(await repo.findOne({ where: { id } })).toHaveProperty("id", id);
      expect(await repo.count()).toBe(2);
    });
    // ScopeGuard reads the roles from request.auth first, then request.user.
    await refusesReads(repo, "ForbiddenException", {
      auth: { roles: ["member"] },
      user: { roles: ["admin"] },
    });
    expect(
      ids(await run({ user: { roles: ["admin"] } }, () => repo.find()))
    ).toEqual(["a1", "b1"]);
  });

  test("[382.9] an extension injects the generated provider", async () => {
    const response = await get("plain/find", "A");
    expect(response.status).toBe(200);
    expect(ids(response.value)).toEqual(["a1"]);
    expect(main.guards.ProjectScopedRepository).toBeDefined();
    expect(main.guards.CountryScopedRepository).toBeUndefined();
  });

  test(
    "[383.8] the provider compiles with the scoped read and write API",
    () => {
      const repo = provider("Project");
      const methods = new Set<string>();
      for (
        let proto = Object.getPrototypeOf(repo);
        proto !== Object.prototype;
        proto = Object.getPrototypeOf(proto)
      )
        for (const name of Object.getOwnPropertyNames(proto)) methods.add(name);
      methods.delete("constructor");
      expect([...methods].sort()).toEqual([
        "count",
        "delete",
        "find",
        "findOne",
        "save",
        "unscoped",
        "update",
      ]);
      expect(Object.keys(repo)).toEqual([]);
      expect("createQueryBuilder" in repo).toBe(false);
      expect(typeErrors()).toBe("");
    },
    COMPILE_TIMEOUT
  );

  test("[383.1] save sets the caller's tenant", async () => {
    const repo = provider("Project");
    await run(caller(), async () => {
      const saved = await repo.save({ id: "saved-project", title: "draft" });
      expect(saved.organizationId).toBe("A");
      expect(await repo.findOne({ where: { id: saved.id } })).toHaveProperty("title", "draft");
      await repo.delete({ id: saved.id });
    });
  });

  test("[383.2] save refuses a value outside the caller's tenant", async () => {
    const repo = provider("Project");
    await expect(run(caller(), () => repo.save({
      id: "another-project", organizationId: "B", title: "draft",
    }))).rejects.toHaveProperty("name", "ForbiddenException");
    expect(await repo.unscoped().existsBy({ id: "another-project" })).toBe(false);
  });

  test("[383.3] save refuses an existing row outside the caller's tenant", async () => {
    const repo = provider("Project");
    await expect(run(caller(), () => repo.save({ id: "b1", title: "draft" })))
      .rejects.toHaveProperty("name", "ForbiddenException");
    expect(await repo.unscoped().findOneBy({ id: "b1" })).toHaveProperty("title", "beta");
  });

  test("[383.4] update keeps changes in the caller's tenant", async () => {
    const repo = provider("Project");
    await run(caller(), async () => {
      await repo.update({ id: "b1" }, { title: "draft" });
      try {
        await repo.update({ id: "a1" }, { title: "draft" });
        expect(await repo.findOne({ where: { id: "a1" } })).toHaveProperty("title", "draft");
      } finally {
        await repo.update({ id: "a1" }, { title: "alpha" });
      }
    });
    expect(await repo.unscoped().findOneBy({ id: "b1" })).toHaveProperty("title", "beta");
  });

  test("[383.5] delete keeps rows outside the caller's tenant", async () => {
    const repo = provider("Project");
    await run(caller(), async () => {
      await repo.delete({ id: "b1" });
      await repo.save({ id: "temporary", title: "draft" });
      await repo.delete({ id: "temporary" });
      expect(await repo.unscoped().existsBy({ id: "temporary" })).toBe(false);
    });
    expect(await repo.unscoped().existsBy({ id: "b1" })).toBe(true);
  });

  test("[383.6] every write requires a request and a tenant", async () => {
    const repo = provider("Project");
    for (const write of [
      () => repo.save({ id: "a1", title: "draft" }),
      () => repo.update({ id: "a1" }, { title: "draft" }),
      () => repo.delete({ id: "a1" }),
    ]) {
      await expect(write()).rejects.toHaveProperty("name", "ForbiddenException");
      await expect(run({ auth: {} }, write)).rejects.toHaveProperty("name", "ForbiddenException");
    }
    expect(queries).toEqual([]);
  });

  test("[383.7] a service caller and bypass role keep unfiltered write access", async () => {
    const repo = provider("Project");
    for (const auth of [{ serviceId: "service" }, { roles: ["admin"] }]) {
      await run({ auth }, async () => {
        const row = { id: "other-tenant", organizationId: "B", title: "draft" };
        expect(await repo.save(row)).toHaveProperty("organizationId", "B");
        try {
          await repo.update({ id: row.id }, { title: "final" });
          expect(await repo.findOne({ where: { id: row.id } })).toHaveProperty("title", "final");
        } finally {
          await repo.delete({ id: row.id });
        }
        expect(await repo.unscoped().existsBy({ id: row.id })).toBe(false);
      });
    }
  });

  test("[383.9] nested paths apply to saves, updates and deletes", async () => {
    const repo = provider("Task");
    await run(caller(), async () => {
      await expect(repo.save({ id: "new-task", projectId: "b1" }))
        .rejects.toHaveProperty("name", "ForbiddenException");
      expect(await repo.unscoped().existsBy({ id: "new-task" })).toBe(false);
      expect(await repo.save({ id: "new-task", projectId: "a1" })).toHaveProperty("userId", "user-a");
      await expect(repo.update({ id: "new-task" }, { projectId: "b1" }))
        .rejects.toHaveProperty("name", "ForbiddenException");
      await repo.delete({ id: "t3" });
      expect(await repo.unscoped().existsBy({ id: "t3" })).toBe(true);
      await repo.delete({ id: "new-task" });
      expect(await repo.unscoped().existsBy({ id: "new-task" })).toBe(false);
    });
  });

  test("[383.10] scoped writes preserve append-only behavior", async () => {
    const wrapped = new main.guards.ScopedRepository(db.getRepository(main.entity("Project")), {
      ...main.guards.ENTITY_SCOPES.projects,
      appendOnly: true,
    });
    await run(caller(), async () => {
      await expect(wrapped.save({ id: "a1", title: "draft" })).rejects.toHaveProperty("name", "ConflictException");
      await expect(wrapped.update({ id: "a1" }, { title: "draft" })).rejects.toHaveProperty("name", "ForbiddenException");
      await expect(wrapped.delete({ id: "a1" })).rejects.toHaveProperty("name", "ForbiddenException");
    });
  });

  test("[382.11] a caller filter cannot widen the tenant scope", async () => {
    const repo = provider("Project");
    await run(caller(), async () => {
      const options = { where: [{ title: "alpha" }, { title: "beta" }] };
      expect(ids(await repo.find(options))).toEqual(["a1"]);
      expect(options).toEqual({
        where: [{ title: "alpha" }, { title: "beta" }],
      });
      expect(await repo.findOne({ where: { organizationId: "B" } })).toBeNull();
      expect(await repo.count({ where: { organizationId: "B" } })).toBe(0);
      const others = [
        { where: [{ title: "beta" }, {}] },
        { where: { organizationId: inOperator(["B"]) } },
        { where: [{}, { organizationId: notOperator("A") }] },
      ];
      for (const other of others)
        expect(ids(await repo.find(other))).not.toContain("b1");
    });
  });

  test("[382.12] nested and multiple scope rules all apply", async () => {
    const repo = provider("Task");
    await run(caller(), async () => {
      expect(ids(await repo.find())).toEqual(["t1"]);
      expect(await repo.count()).toBe(1);
      expect(await repo.findOne({ where: { id: "t1" } })).toHaveProperty(
        "id",
        "t1"
      );
      expect(await repo.findOne({ where: { id: "t2" } })).toBeNull();
      expect(await repo.findOne({ where: { id: "t3" } })).toBeNull();
      // The caller's own filter, join, page and columns still work.
      const [row, ...rest] = await repo.find({
        where: { project: { title: inOperator(["alpha", "beta"]) } },
        relations: { project: true },
        order: { id: "DESC" },
        take: 5,
      });
      expect(rest).toEqual([]);
      expect(row.project.id).toBe("a1");
      expect(
        await repo.findOne({ select: { userId: true }, where: {} })
      ).toEqual({ userId: "user-a" });
    });
  });

  test("[382.13] concurrent requests keep their own caller", async () => {
    const [a, b] = await Promise.all([
      get("plain/find?delay=60", "A"),
      get("plain/find?delay=30", "B"),
    ]);
    expect(ids(a.value)).toEqual(["a1"]);
    expect(ids(b.value)).toEqual(["b1"]);
    await refusesReads(
      server.get(main.guards.ProjectScopedRepository, { strict: false }),
      "ForbiddenException"
    );
  });

  test("[382.14] a scope field falls back to the caller's workspace", async () => {
    const repo = provider("Project", tenant);
    await run(
      { auth: { workspaceId: "A" } },
      async () => {
        expect(ids(await repo.find())).toEqual(["a1"]);
        expect(await repo.count()).toBe(1);
        expect(await repo.findOne({ where: { id: "a1" } })).not.toBeNull();
        expect(await repo.findOne({ where: { id: "b1" } })).toBeNull();
      },
      tenant
    );
  });

  test("[382.15] Public and SkipScopeCheck routes stay scoped", async () => {
    for (const route of ["public", "skip"]) {
      for (const read of ["find", "findOne", "count"]) {
        queries.length = 0;
        const refused = await get(`${route}/${read}`);
        expect(refused.status).toBe(403);
        expect(queries).toEqual([]);
      }
      const response = await get(`${route}/find`, "A");
      expect(response.status).toBe(200);
      expect(ids(response.value)).toEqual(["a1"]);
    }
  });

  test(
    "[382.16] the providers work without a sign-in configuration",
    async () => {
      expect(noAuth.files.map((file) => file.path)).not.toContain(
        "guards/auth.guard.ts"
      );
      expect(typeErrors()).toBe("");
      const repo = provider("Project", noAuth);
      const find = async (request: any) =>
        ids(await run(request, () => repo.find(), noAuth));
      expect(await find({ auth: { serviceId: "service-1" } })).toEqual([
        "a1",
        "b1",
      ]);
      expect(await find({ user: { organizationId: "A" } })).toEqual(["a1"]);
      await expect(
        find({ auth: { organizationId: "A" } })
      ).rejects.toHaveProperty("name", "ForbiddenException");
    },
    COMPILE_TIMEOUT
  );

  test("[382.17] a list of allowed values limits every read", async () => {
    const repo = provider("Visit");
    await run(visitor(["f1", "f2"]), async () => {
      expect(ids(await repo.find())).toEqual(["v1", "v2"]);
      expect(await repo.count()).toBe(2);
      expect(await repo.findOne({ where: { id: "v3" } })).toBeNull();
      expect(await repo.findOne({ where: { id: "v4" } })).toBeNull();
    });
  });

  test("[382.18] an empty list of allowed values matches no row", async () => {
    const repo = provider("Visit");
    await run(visitor([]), async () => {
      expect(await repo.find()).toEqual([]);
      expect(await repo.count()).toBe(0);
      expect(await repo.findOne({ where: { id: "v1" } })).toBeNull();
    });
  });

  test("[382.19] a nested scope path refuses a list", async () => {
    const repo = provider("VisitComment");
    await refusesReads(repo, "ForbiddenException", visitor(["f1"]));
    expect(ids(await run(visitor("f1"), () => repo.find()))).toEqual(["vc1"]);
  });

  test("[382.20] a cache with a fixed id is refused for every caller", async () => {
    const repo = provider("Project");
    const callers = [
      caller(),
      { auth: { serviceId: "service-1", roles: [] } },
      { auth: { organizationId: "A", roles: ["admin"] } },
    ];
    for (const request of callers)
      await refusesReads(repo, "BadRequestException", request, {
        cache: { id: "projects", milliseconds: 1000 },
      });
    expect(ids(await run(caller(), () => repo.find({ cache: 1000 })))).toEqual([
      "a1",
    ]);
  });

  test("[382.21] two scope paths can share a relation", async () => {
    const repo = provider("Comment");
    await run(caller(), async () => {
      expect(ids(await repo.find())).toEqual(["c1"]);
      expect(await repo.count()).toBe(1);
      expect(await repo.findOne({ where: { id: "c2" } })).toBeNull();
      expect(await repo.findOne({ where: { id: "c3" } })).toBeNull();
    });
  });

  test("[382.22] a list compares with the column type as routes do", async () => {
    const cases: Array<[Variant, any[], string[]]> = [
      [integer, [1, "02"], ["v1"]],
      [integer, ["01"], []],
      [integer, [1, null], []],
      [decimal, [1], []],
    ];
    for (const [variant, slot, expected] of cases) {
      const repo = provider("Visit", variant);
      const request = { slot, auth: { userId: "user-a" } };
      const rows = await run(request, () => repo.find(), variant);
      expect(ids(rows)).toEqual(expected);
    }
  });
});
