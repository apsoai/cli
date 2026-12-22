import * as crypto from "crypto";
import * as http from "http";
import * as path from "path";
import * as ts from "typescript";
import { UnknownElementException } from "@nestjs/core/errors/exceptions/unknown-element.exception";
import pluralize from "pluralize";
import { ApsorcType } from "../../src/lib/apsorc-parser";
import { AuthConfig } from "../../src/lib/types";
import { generateTypeScriptService } from "./typescript-service";

/**
 * Runs the guards `apso generate` writes for a TypeScript GraphQL service on
 * GraphQL resolver calls, in this process: the generated guard files are
 * compiled and loaded with small stand-ins for Nest and TypeORM, the rows
 * live in memory, and a stand-in resolver runs each call the guards let
 * through with the args the guards left. The token check is the real one:
 * jose verifies RS256 tokens against a JWKS this harness serves.
 *
 * It proves what the guards decide. scripts/auth-smoke.mjs proves the same
 * on a started service on Postgres.
 */

// jose is ES modules only, which Jest's module loader cannot require.
const nodeRequire = (process as any).getBuiltinModule("node:module").createRequire(__filename);

class HttpException extends Error {
  constructor(readonly response: unknown, readonly status: number) {
    super(typeof response === "string" ? response : String((response as any)?.message ?? "error"));
  }
}
const exception = (status: number, fallback: string) =>
  class extends HttpException {
    constructor(response: unknown = fallback) {
      super(response, status);
    }
  };
/** A stub that does nothing. */
function noop(): void {
  // The stubbed Nest function has no effect in this harness.
}
const decorator = () => noop;
const meta = (name: string) => ({ name, primaryColumns: [{ propertyName: "id", isGenerated: true }] });
const NEST_COMMON = {
  Injectable: decorator,
  Global: decorator,
  Module: decorator,
  SetMetadata: decorator,
  createParamDecorator: decorator,
  BadRequestException: exception(400, "Bad Request"),
  UnauthorizedException: exception(401, "Unauthorized"),
  ForbiddenException: exception(403, "Forbidden"),
  ConflictException: exception(409, "Conflict"),
};
/** extensions.code as @nestjs/apollo sets it for an HttpException. */
const CODES: Record<number, string> = { 400: "BAD_REQUEST", 401: "UNAUTHENTICATED", 403: "FORBIDDEN", 404: "NOT_FOUND", 409: "CONFLICT" };

/** Each entity's to-one relations: relation name -> parent entity. Foreign keys are <relation>Id. */
export type Model = Record<string, Record<string, string>>;

type Row = Record<string, any>;

/** The rows, as TypeORM's repository and metadata API shows them to the guards. */
class Rows {
  readonly tables: Record<string, Row[]> = {};
  private next = 1;
  constructor(private readonly model: Model) {
    for (const name of Object.keys(model)) this.tables[name] = [];
  }

  insert(entity: string, values: Row): Row {
    const row = { ...values, id: this.next++ };
    this.tables[entity].push(row);
    return row;
  }

  /** One row by id, or undefined. */
  byId(entity: string, id: unknown): Row | undefined {
    return this.tables[entity].find((r) => String(r.id) === String(id));
  }

  private matches(entity: string, row: Row, where: Row): boolean {
    return Object.entries(where).every(([key, value]) => {
      const parent = this.model[entity][key];
      if (parent && value !== null && typeof value === "object") {
        const parentRow = this.byId(parent, row[`${key}Id`]);
        return parentRow !== undefined && this.matches(parent, parentRow, value);
      }
      return String(row[key]) === String(value);
    });
  }

  /** A row with the relations on a dotted path loaded: 'project', 'task.project'. */
  private withRelations(entity: string, row: Row, relations: string[]): Row {
    const copy: Row = { ...row };
    for (const relation of relations) {
      let [on, from] = [copy, entity];
      for (const hop of relation.split(".")) {
        const parent = this.model[from][hop];
        if (!parent) break;
        on[hop] = on[hop] ?? { ...this.byId(parent, on[`${hop}Id`]) };
        [on, from] = [on[hop], parent];
      }
    }
    return copy;
  }

  repository(entity: string): unknown {
    return {
      metadata: this.metadata(entity),
      findOne: async ({ where, relations = [] }: { where: Row; relations?: string[] }) => {
        const row = this.tables[entity].find((r) => this.matches(entity, r, where));
        return row && this.withRelations(entity, row, relations);
      },
      find: async ({ where }: { where: Row }) => this.tables[entity].filter((r) => this.matches(entity, r, where)),
    };
  }

  metadata(entity: string): unknown {
    const toOne = Object.entries(this.model[entity]).map(([relation, parent]) => ({
      propertyName: relation,
      isManyToOne: true,
      isOneToOneOwner: false,
      joinColumns: [{ propertyName: `${relation}Id`, isPrimary: false, isVirtual: false, referencedColumn: { propertyName: "id" } }],
      inverseEntityMetadata: meta(parent),
    }));
    const toMany = Object.entries(this.model).flatMap(([child, parents]) =>
      Object.entries(parents)
        .filter(([, parent]) => parent === entity)
        .map(() => ({
          propertyName: `${child.charAt(0).toLowerCase()}${child.slice(1)}s`,
          isManyToOne: false,
          isOneToOneOwner: false,
          joinColumns: [],
          inverseEntityMetadata: meta(child),
        }))
    );
    return {
      ...meta(entity),
      relations: [...toOne, ...toMany],
      findColumnWithPropertyName: () => ({ type: "integer" }),
    };
  }
}

/** A nestjs-query filter on one row: and, or and the field comparisons. */
function passes(row: Row, filter: any): boolean {
  if (!filter) return true;
  return Object.entries(filter).every(([key, value]: [string, any]) => {
    if (key === "and") return (value as any[]).every((f) => passes(row, f));
    if (key === "or") return (value as any[]).some((f) => passes(row, f));
    const actual = row[key];
    return Object.entries(value).every(([cmp, expected]: [string, any]) => {
      switch (cmp) {
        case "eq":
          return String(actual) === String(expected);
        case "neq":
          return String(actual) !== String(expected);
        case "in":
          if (!Array.isArray(expected) || expected.length === 0) throw new Error("Invalid in value expected a non-empty array");
          return expected.some((v) => String(v) === String(actual));
        case "is":
          return expected === null ? actual === null || actual === undefined : actual === expected;
        case "isNot":
          return expected === null ? actual !== null && actual !== undefined : actual !== expected;
        case "gt":
          return actual > expected;
        case "lt":
          return actual < expected;
        default:
          throw new Error(`unknown comparison ${cmp}`);
      }
    });
  });
}

/** The answer to one root field: its data, or its error as GraphQL reports it. */
export interface FieldResult {
  data?: any;
  error?: { code: string; message: string };
}

export interface GraphqlService {
  rows: Rows;
  /** One GraphQL request: each [alias, field, args] is a root field, and they share the request. */
  request(headers: Record<string, string>, fields: [string, string, Record<string, any>][], scope?: Record<string, unknown>): Promise<Record<string, FieldResult>>;
  /** One root field. */
  call(headers: Record<string, string>, field: string, args?: Record<string, any>): Promise<FieldResult>;
  token(claims: Record<string, unknown>): string;
  close(): Promise<void>;
}

export const API_KEY = "apso_test_316_key";

/**
 * Generate the service for an .apsorc with apiType graphql and JWT sign-in,
 * and load its guards.
 * @param {ApsorcType} apsorc - The schema.
 * @param {Model} model - Each entity's to-one relations, for the in-memory rows.
 * @param {Record<string, string>} claims - auth.claims: where the token carries the tenant and roles.
 * @returns {Promise<GraphqlService>} The service.
 */
export async function graphqlService(apsorc: ApsorcType, model: Model, claims: Record<string, string>): Promise<GraphqlService> {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwks = JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] });
  const server = http.createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(jwks);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const issuer = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const auth = { provider: "jwt", jwt: { issuer, jwksUri: `${issuer}/jwks.json` }, claims } as unknown as AuthConfig;

  const files = await generateTypeScriptService(apsorc, "graphql", auth);
  const cache = new Map<string, { exports: any }>();
  const stubs: Record<string, unknown> = {
    "@nestjs/common": NEST_COMMON,
    "@nestjs/core": { Reflector: class {
        getAllAndOverride = noop;
        get = noop;
      },
    },
    "@nestjs/core/errors/exceptions/unknown-element.exception": { UnknownElementException },
    "@nestjs/typeorm": { InjectRepository: decorator, TypeOrmModule: { forFeature: () => ({}) } },
    typeorm: { DataSource: class {}, Repository: class {}, In: (v: unknown) => v, IsNull: () => null },
    "@nestjs/graphql": { GqlExecutionContext: { create: (context: any) => context.gql } },
    jose: nodeRequire("jose"),
    crypto,
  };
  const load = (file: string): any => {
    const cached = cache.get(file);
    if (cached) return cached.exports;
    const source = files.get(`${file}.ts`);
    if (source === undefined) throw new Error(`not generated: ${file}.ts`);
    const js = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true },
    }).outputText;
    const module = { exports: {} as any };
    cache.set(file, module);
    const require = (spec: string) => {
      if (spec.startsWith(".")) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
        // An entity class is only a token for @InjectRepository.
        if (target.endsWith(".entity")) return { [path.posix.basename(target, ".entity")]: class {} };
        return load(target);
      }
      if (spec in stubs) return stubs[spec];
      throw new Error(`${file} imports ${spec}, which the harness does not provide`);
    };
    // eslint-disable-next-line no-new-func -- the generated guard, compiled above
    new Function("require", "module", "exports", js)(require, module, module.exports);
    return module.exports;
  };

  const rows = new Rows(model);
  const dataSource = { getMetadata: (name: string) => rows.metadata(name), getRepository: (name: string) => rows.repository(name) };
  const reflector = new (stubs["@nestjs/core"] as any).Reflector();
  const saved = process.env.APSO_API_KEY;
  process.env.APSO_API_KEY = API_KEY;
  const { ApiKeyGuard } = load("guards/key.guard");
  const { AuthGuard } = load("guards/auth.guard");
  const guards: { canActivate(context: unknown): Promise<boolean> }[] = [new ApiKeyGuard(reflector, new AuthGuard(reflector))];
  if (saved === undefined) delete process.env.APSO_API_KEY;
  else process.env.APSO_API_KEY = saved;
  if (files.has("guards/permission.guard.ts")) guards.push(new (load("guards/permission.guard").PermissionGuard)(reflector));
  if (files.has("guards/scope.guard.ts")) {
    const { ScopeGuard, ENTITY_SCOPES, ROUTE_ENTITIES } = load("guards/scope.guard");
    const repositories = Object.keys(ENTITY_SCOPES).map((route) => rows.repository(ROUTE_ENTITIES[route]));
    const moduleRef = {
      get() {
        throw new UnknownElementException();
      },
    };
    const scope = new ScopeGuard(reflector, ...repositories, dataSource, moduleRef);
    scope.onModuleInit();
    guards.push(scope);
  }
  const { GRAPHQL_OPERATIONS } = load("guards/graphql-operations");
  const entityOf: Record<string, string> = Object.fromEntries(
    Object.keys(model).map((name) => [pluralize(name).toLowerCase(), name])
  );

  /** What the nestjs-query resolver does with the args the guards let through. */
  const resolve = (field: string, args: Record<string, any>): any => {
    const op = GRAPHQL_OPERATIONS[field];
    const entity = entityOf[op.route];
    const notFound = () => Object.assign(new HttpException(`Unable to find ${entity} with id: ${args.id}`, 404));
    if (op.operation === "read" && !op.many) {
      const row = rows.byId(entity, args.id);
      if (!row) throw notFound();
      return { ...row };
    }
    if (op.operation === "read") return { edges: rows.tables[entity].filter((r) => passes(r, args.filter)).map((node) => ({ node: { ...node } })) };
    if (op.operation === "create") return { ...rows.insert(entity, args.input[op.input]) };
    const row = rows.byId(entity, args.input.id);
    if (!row) throw notFound();
    if (op.operation === "update") return { ...Object.assign(row, args.input.update) };
    rows.tables[entity] = rows.tables[entity].filter((r) => r !== row);
    return { ...row };
  };

  const request: GraphqlService["request"] = async (headers, fields, scope) => {
    const req = {
      headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
      method: "POST",
      path: "/graphql",
      url: "/graphql",
      scope,
      res: { setHeader: noop },
    };
    // Query fields run side by side, as GraphQL runs them.
    const answers = await Promise.all(
      fields.map(async ([alias, field, args]): Promise<[string, FieldResult]> => {
        const context = {
          getType: () => "graphql",
          getHandler: () => resolve,
          getClass: () => Object,
          switchToHttp: () => ({ getRequest: noop, getResponse: () => args }),
          gql: { getContext: () => ({ req }), getArgs: () => args, getInfo: () => ({ fieldName: field, path: { key: alias, prev: undefined } }) },
        };
        try {
          for (const guard of guards) {
            // eslint-disable-next-line no-await-in-loop -- the guards run in order
            await guard.canActivate(context);
          }
          return [alias, { data: resolve(field, args) }];
        } catch (error) {
          if (!(error instanceof HttpException)) throw error;
          return [alias, { error: { code: CODES[error.status], message: error.message } }];
        }
      })
    );
    return Object.fromEntries(answers);
  };

  return {
    rows,
    request,
    call: async (headers, field, args = {}) => {
      const answers = await request(headers, [[field, field, args]]);
      return answers[field];
    },
    token: (payload) => {
      const now = Math.floor(Date.now() / 1000);
      const body = { iss: issuer, sub: "user-1", iat: now, exp: now + 600, ...payload };
      const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
      const head = `${b64({ alg: "RS256", typ: "JWT", kid: "k1" })}.${b64(body)}`;
      return `${head}.${crypto.sign("sha256", Buffer.from(head), privateKey).toString("base64url")}`;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
