import { jest } from "@jest/globals";
import { ChildProcess, execFileSync, fork } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import { AddressInfo } from "net";
import * as path from "path";
import * as ts from "typescript";
// eslint-disable-next-line node/no-missing-import -- eslint-plugin-node cannot resolve package "exports" subpaths
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
// eslint-disable-next-line node/no-missing-import -- eslint-plugin-node cannot resolve package "exports" subpaths
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// eslint-disable-next-line node/no-missing-import -- eslint-plugin-node cannot resolve package "exports" subpaths
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import Generate from "../../src/commands/generate";
import SchemaValidate from "../../src/commands/schema/validate";
import { StorageConfig, StoragePolicy } from "../../src/lib/storage";

/**
 * apsoai/cli#469 and #500: generates a TypeScript service with storage, starts it as its
 * own process on PGlite, and gives it a local sign-in provider and a local
 * platform storage API. @apso/mcp is the published package.
 */

export type Json = Record<string, any>;
export const BUCKET_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const API_KEY = "service-key-fixture-0123456789";
/** Each signed-in user can use the four file tools. */
export const SIGNED_IN: StoragePolicy = { operations: ["upload", "list", "download", "remove"], condition: { type: "signed-in" } };
/** The bucket "invoices" with these policies. An undefined value leaves out the policies property. */
export const storageWith = (policies?: StoragePolicy[]): StorageConfig => ({
  buckets: [{ name: "invoices", public: false, versioning: true, ...(policies && { policies }) }],
});
export const STORAGE = storageWith([SIGNED_IN]);
export const ALL = ["upload", "write", "list", "download", "remove"].map((grant) => "storage:" + grant);
export const FILE_TOOLS = ["upload_file", "download_file", "list_files", "delete_file"];
const root = path.join(__dirname, "..", "..");

// ---------- Projects ----------

/** The part of the stock service template bootstrap that the CLI reads and changes. */
export const BOOTSTRAP = `import { INestApplication } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';

export async function configureNestApp(app: INestApplication): Promise<void> {
  const document = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('API').setVersion('1.0').build());
  SwaggerModule.setup('_docs', app, document);
}
`;
export const WIRED_BOOTSTRAP =
  "import { mountMcp } from '@apso/mcp';\n" + BOOTSTRAP.replace("app, document);\n}", "app, document);\n  mountMcp(app, document);\n}");

const MAIN = `import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureNestApp } from './config/nest-app.config';
import { record } from './record';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  record(app);
  await configureNestApp(app);
  await app.listen(Number(process.env.APP_PORT), '127.0.0.1');
  return app;
}

export const started = bootstrap();
`;
const APP_MODULE = `import { Controller, Get, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PGliteDriver } from 'typeorm-pglite';
import autogen from './autogen';

@Controller('health')
export class HealthController {
  @Get()
  health() {
    return { ok: true };
  }
}

@Module({
  imports: [
    TypeOrmModule.forRoot({ type: 'postgres', driver: new PGliteDriver().driver, autoLoadEntities: true, synchronize: true } as any),
    ...(autogen as any[]),
  ],
  controllers: [HealthController],
})
export class AppModule {}
`;
// Reports the headers each middleware and each route handler receives to the test, outside the log.
const RECORD = `import { INestApplication } from '@nestjs/common';

export function record(app: INestApplication): void {
  const send = (at: string, req: any) => process.send!({ at, method: req.method, url: req.originalUrl ?? req.url, headers: { ...req.headers } });
  app.use((req: any, _res: any, next: () => void) => {
    send('middleware', req);
    next();
  });
  app.useGlobalInterceptors({
    intercept(context: any, next: any) {
      send('handler', context.switchToHttp().getRequest());
      return next.handle();
    },
  } as any);
}
`;
// Runs one service at a time. A new service loads the generated modules again, because they
// read settings when they load. The database process is slow to start, so the services share it.
const HOST = `let app;
process.on('message', async ({ main, env, sync }) => {
  if (sync) {
    console.log('sync ' + sync);
    console.error('sync ' + sync);
    return;
  }
  if (app) {
    const server = app.getHttpServer();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
  for (const file of Object.keys(require.cache)) if (/storage-mcp-\\w+.dist/.test(file)) delete require.cache[file];
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, env);
  app = await require(main).started;
  process.send({ ready: env.APP_PORT });
});
`;

export const PROJECT = { name: "Project", created_at: true, updated_at: true, fields: [{ name: "title", type: "text" }] };
export const AUTH = {
  provider: "jwt",
  jwt: { issuer: "https://issuer.example.com/", audience: "api" },
  claims: { workspaceId: "tenant" },
};

/** An .apsorc of a TypeScript service with one bucket and sign-in. An undefined value removes a property. */
export const apsorc = (over: Json = {}): Json => ({
  version: 2,
  rootFolder: "src",
  language: "typescript",
  apiType: "Rest",
  auth: AUTH,
  storage: STORAGE,
  entities: [PROJECT],
  relationships: [],
  ...over,
});

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

export const PACKAGE = { name: "storage-mcp-fixture", private: true, dependencies: { "@nestjs/common": "^10.4.22" } };

/** Write the files of a project that are not generated. */
export function writeProject(dir: string, schema: Json, { bootstrap = BOOTSTRAP, dependencies = {} }: { bootstrap?: string; dependencies?: Json } = {}): void {
  write(path.join(dir, ".apsorc"), JSON.stringify(schema));
  write(path.join(dir, "package.json"), JSON.stringify({ ...PACKAGE, dependencies: { ...PACKAGE.dependencies, ...dependencies } }, null, 2) + "\n");
  write(path.join(dir, "src/config/nest-app.config.ts"), bootstrap);
}

/** A project below tmp/ in this repo, so Node finds the development dependencies. */
export function serviceProject(schema: Json): string {
  fs.mkdirSync(path.join(root, "tmp"), { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, "tmp", "storage-mcp-"));
  // Its own repository, so apso generate does not install its hooks in this one.
  execFileSync("git", ["init", "-q", dir]);
  writeProject(dir, schema);
  write(path.join(dir, "src/main.ts"), MAIN);
  write(path.join(dir, "src/app.module.ts"), APP_MODULE);
  write(path.join(dir, "src/record.ts"), RECORD);
  write(path.join(dir, "host.js"), HOST);
  write(
    path.join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { module: "commonjs", target: "es2021", emitDecoratorMetadata: true, experimentalDecorators: true, skipLibCheck: true, types: ["node"] },
      include: ["src/**/*"],
      exclude: ["**/*.spec.ts"],
    })
  );
  return dir;
}

export const read = (dir: string, file: string): string => fs.readFileSync(path.join(dir, file)).toString();

/** The path and content of each file of a project, without the Git data and the compiled files. */
export const projectFiles = (dir: string): Record<string, string> =>
  Object.fromEntries(
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
      .filter((file) => !/^(\.git|dist)\//.test(file))
      .sort()
      .map((file) => [file, read(dir, file)])
  );

type Outcome = { output: string; error?: any };

/** Run a command in a project and record what it prints. */
async function command(dir: string, run: () => Promise<unknown>): Promise<Outcome> {
  const lines: string[] = [];
  const keep = (text?: unknown) => {
    lines.push(String(text));
  };
  const warn = (text: any) => {
    keep(text);
    return text;
  };
  const spies = [
    jest.spyOn(console, "log").mockImplementation(keep),
    jest.spyOn(console, "warn").mockImplementation(keep),
    jest.spyOn(Generate.prototype, "log").mockImplementation(keep),
    jest.spyOn(Generate.prototype, "logToStderr").mockImplementation(keep),
    jest.spyOn(Generate.prototype, "warn").mockImplementation(warn),
    jest.spyOn(SchemaValidate.prototype, "log").mockImplementation(keep),
    jest.spyOn(SchemaValidate.prototype, "warn").mockImplementation(warn),
  ];
  const cwd = process.cwd();
  const { exitCode } = process;
  process.chdir(dir);
  let error: any;
  try {
    await run();
  } catch (error_) {
    error = error_;
  } finally {
    process.chdir(cwd);
    process.exitCode = exitCode;
    for (const spy of spies) spy.mockRestore();
  }
  return { output: lines.join("\n"), error };
}

/** apso generate --language <language> --skip-format */
export const tryGenerate = (dir: string, language = "typescript"): Promise<Outcome> =>
  command(dir, () => Generate.run(["--language", language, "--skip-format"]));

export async function generate(dir: string, language = "typescript"): Promise<string> {
  const { output, error } = await tryGenerate(dir, language);
  if (error) throw new Error(`${error.message}\n${output}`);
  return output;
}

/** apso schema validate --local */
export const validate = (dir: string): Promise<Outcome> => command(dir, () => SchemaValidate.run(["--local"]));

/** The scaffold_api tool of apso mcp serve. */
export async function scaffoldApi(dir: string): Promise<string> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "bin", "dev"), "mcp", "serve"],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", TS_NODE_TRANSPILE_ONLY: "1", APSO_TELEMETRY: "0", DO_NOT_TRACK: "1" },
    stderr: "ignore",
  });
  const client = new Client({ name: "apso-cli-test", version: "0.0.0" });
  try {
    // The CLI starts from its TypeScript source, which is slow on a busy machine.
    await client.connect(transport, { timeout: 120_000 });
    const result = (await client.callTool({ name: "scaffold_api", arguments: {} }, undefined, { timeout: 120_000 })) as Json;
    const text = result.content.map((item: Json) => item.text).join("\n");
    if (result.isError) throw new Error(text);
    return text;
  } finally {
    await client.close();
  }
}

/** Compile src/ to dist/. apso generate already checked the types. */
export function compile(dir: string): void {
  fs.rmSync(path.join(dir, "dist"), { recursive: true, force: true });
  for (const [file, text] of Object.entries(projectFiles(dir))) {
    if (!file.startsWith("src/") || !file.endsWith(".ts") || file.endsWith(".spec.ts")) continue;
    const { outputText } = ts.transpileModule(text, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, emitDecoratorMetadata: true, experimentalDecorators: true },
    });
    write(path.join(dir, "dist", file.slice("src/".length).replace(/\.ts$/, ".js")), outputText);
  }
}

// ---------- Tokens ----------

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const pem = (key: crypto.KeyObject) => key.export({ type: "pkcs8", format: "pem" }).toString();

function sign(alg: "RS256" | "ES256", kid: string, key: crypto.KeyObject, claims: Json): string {
  const now = Math.floor(Date.now() / 1000);
  const text = b64({ alg, kid }) + "." + b64({ iat: now, exp: now + 600, ...claims });
  return text + "." + crypto.sign("sha256", Buffer.from(text), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
}

const listen = async (server: http.Server): Promise<string> => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
};

export const rsaKey = pem(crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey);

/** The sign-in provider of the app and the token issuer of the platform gateway. */
export async function startIssuer() {
  const user = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const gateway = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const keys = [
    { ...user.publicKey.export({ format: "jwk" }), kid: "user", alg: "RS256" },
    { ...gateway.publicKey.export({ format: "jwk" }), kid: "gateway", alg: "ES256" },
  ];
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys }));
  });
  const url = await listen(server);
  return {
    url,
    close: () => server.close(),
    /** The Authorization header of a signed-in user. */
    user: (claims: Json): Record<string, string> => ({
      authorization: "Bearer " + sign("RS256", "user", user.privateKey, { iss: AUTH.jwt.issuer, aud: "api", sub: "user_1", roles: ["member"], ...claims }),
    }),
    gateway: (sub: string): Record<string, string> => ({
      "x-apso-service-token": sign("ES256", "gateway", gateway.privateKey, { iss: "https://gateway.example.com", aud: "service-ref", sub }),
    }),
  };
}

// ---------- The platform storage API ----------

type Version = { id: string; bytes: Buffer };
type StoredFile = { id: string; name: string; versions: Version[] };
export type PlatformRequest = { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer; token?: string; claims?: Json; header?: Json };

/** A storage API in memory for workspace 10, service 20 and environment staging. */
export async function startPlatform() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  // The one tenant that has the bucket and its files.
  let owner = "default";
  let base = "";
  const files: StoredFile[] = [];
  // The bytes of the linked version, by link URL.
  const issued = new Map<string, Buffer>();
  const requests: PlatformRequest[] = [];
  const operators = new Map<string, number>();
  /** The status the platform answers when the key of the service environment has no storage grant. */
  const grant: { refusal?: number } = {};

  const application = (request: PlatformRequest, tenant: string): boolean => {
    const [head, body, signature] = (request.token ?? "").split(".");
    if (!signature) return false;
    request.header = JSON.parse(Buffer.from(head, "base64url").toString());
    request.claims = JSON.parse(Buffer.from(body, "base64url").toString()) as Json;
    const { claims } = request;
    return (
      crypto.verify("sha256", Buffer.from(head + "." + body), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")) &&
      request.header!.alg === "ES256" &&
      claims.iss === "apso:service:20:staging" &&
      claims.aud === "apso-storage" &&
      claims.serviceId === "20" &&
      claims.environmentId === "staging" &&
      claims.tenantId === tenant &&
      claims.exp * 1000 > Date.now()
    );
  };

  const answer = (request: PlatformRequest): [number, Json | Buffer] => {
    const refuse = (status: number): [number, Json] => [status, { statusCode: status, message: "refused" }];
    const url = new URL(request.url, "http://platform");
    const [, tenant, bucket, rest] = /^\/workspaces\/10\/services\/20\/environments\/staging\/tenants\/([^/]+)\/storage\/buckets\/([^/]+)(\/.*)$/.exec(url.pathname) ?? [];
    if (!tenant) return refuse(404);
    const found = tenant === owner && bucket === BUCKET_ID;
    const link = /^\/objects\/([^/]+)\/links$/.exec(rest);
    if (link) {
      // The link route takes a platform session only.
      const status = operators.get(/^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "") ?? 401;
      if (status !== 200) return refuse(status);
      const { version, expiresIn } = JSON.parse(request.body.toString());
      const known = found && files.find((file) => file.id === link[1])?.versions.find((item) => item.id === version);
      if (!known) return refuse(404);
      const address = `${base}/storage/links/${crypto.randomUUID()}`;
      issued.set(address, known.bytes);
      return [200, { url: address, expiresIn }];
    }
    const refusal = application(request, tenant) ? grant.refusal : 401;
    if (refusal) return refuse(refusal);
    if (!found) return refuse(404);
    if (rest === "/objects" && request.method === "GET") {
      const filter = url.searchParams.get("filter") ?? "";
      const objects = files
        .filter((file) => file.name.includes(filter))
        .map((file) => ({ id: file.id, name: file.name, versionId: file.versions[file.versions.length - 1].id }));
      return [200, { objects, count: objects.length, hasMore: false, nextCursor: null }];
    }
    if (rest === "/objects") {
      const name = url.searchParams.get("name") as string;
      const [versionId] = put(name, request.body);
      return [200, { object: { id: files.find((file) => file.name === name)!.id, name, versionId, size: request.body.length } }];
    }
    const download = /^\/objects\/([^/]+)\/versions\/([^/]+)\/download$/.exec(rest);
    if (download) {
      const version = files.find((file) => file.id === download[1])?.versions.find((item) => item.id === download[2]);
      return version ? [200, version.bytes] : refuse(404);
    }
    if (rest === "/batch") {
      const results = JSON.parse(request.body.toString()).entries.map((entry: Json, index: number) => {
        const at = files.findIndex((file) => file.id === entry.objectId);
        const file = files[at];
        if (entry.version !== "all") file.versions = file.versions.filter((item) => item.id !== entry.version);
        if (entry.version === "all" || file.versions.length === 0) files.splice(at, 1);
        return { index, operation: "remove", success: true, status: 200 };
      });
      return [200, { results }];
    }
    return refuse(404);
  };

  /** Add versions (oldest first) to a file of the owner tenant and return their IDs. */
  const put = (name: string, ...contents: (Buffer | string)[]): string[] => {
    let file = files.find((item) => item.name === name);
    if (!file) files.push((file = { id: crypto.randomUUID(), name, versions: [] }));
    const versions = contents.map((content) => ({ id: crypto.randomUUID(), bytes: Buffer.from(content as string) }));
    file.versions.push(...versions);
    return versions.map((version) => version.id);
  };

  const server = http.createServer((req, res) => {
    if (req.url!.startsWith("/storage/links/")) {
      // A person who has the link needs no credential. This is not a request of the service.
      const bytes = issued.get(base + req.url);
      res.writeHead(bytes ? 200 : 404, { "content-type": "application/octet-stream" });
      res.end(bytes);
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const token = /^ApsoApplication (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
      const request: PlatformRequest = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks), token };
      requests.push(request);
      const [status, body] = answer(request);
      res.writeHead(status, { "content-type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json" });
      res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    });
  });
  base = await listen(server);
  return {
    url: base,
    signingKey: pem(privateKey),
    files,
    requests,
    /** The status the link route gives an operator session. */
    operators,
    /** Each link that the link route gave, with the bytes of its version. */
    issued,
    /** Give the bucket and its files to a tenant. */
    own: (tenant: string) => {
      owner = tenant;
    },
    /** Answer each correctly signed storage request with 403. */
    denyGrant: () => {
      grant.refusal = 403;
    },
    put,
    links: () => requests.filter((request) => request.url.endsWith("/links")),
    reset: () => {
      files.length = 0;
      requests.length = 0;
      operators.clear();
      issued.clear();
      owner = "default";
      grant.refusal = undefined;
    },
    close: () => server.close(),
  };
}
export type Platform = Awaited<ReturnType<typeof startPlatform>>;

// ---------- A running service ----------

export type Seen = { at: "middleware" | "handler"; method: string; url: string; headers: Record<string, string> };
export type ToolResult = { isError: boolean; text: string; body: any };

const freePort = async (): Promise<number> => {
  const server = http.createServer();
  const url = await listen(server);
  await new Promise((resolve) => {
    server.close(resolve);
  });
  return Number(new URL(url).port);
};

const toolResult = (result: Json): ToolResult => {
  const text = result.content.map((item: Json) => item.text).join("\n");
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    // Not each tool result is JSON.
  }
  return { isError: Boolean(result.isError), text, body };
};

type Host = { child: ChildProcess; output: { log: string }; seen: Seen[] };

function startHost(dir: string): Host {
  const child = fork(path.join(dir, "host.js"), [], { cwd: dir, env: {}, silent: true, execArgv: [] });
  const host: Host = { child, output: { log: "" }, seen: [] };
  for (const stream of [child.stdout!, child.stderr!])
    stream.on("data", (chunk) => {
      host.output.log += chunk;
    });
  child.on("message", (message: any) => {
    if (message.at) host.seen.push(message);
  });
  return host;
}

let syncs = 0;

/**
 * Start the compiled service of a project. A setting with the value undefined
 * is absent. With "previous", the new service replaces that one in its process.
 */
export async function startService(dir: string, settings: Record<string, string | undefined>, previous?: { host: Host }) {
  const port = await freePort();
  const url = "http://127.0.0.1:" + port;
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", APP_PORT: String(port), MCP_RESOURCE_URL: url + "/mcp" };
  for (const [name, value] of Object.entries(settings)) if (value !== undefined) env[name] = value;
  const host = previous?.host ?? startHost(dir);
  const { child, output, seen } = host;
  /** Wait until the log and the recorded headers have each earlier event. */
  const settle = async () => {
    const id = String((syncs += 1));
    child.send({ sync: id });
    // One marker on stdout and one on stderr.
    while (output.log.split(`sync ${id}\n`).length < 3)
      // eslint-disable-next-line no-await-in-loop -- polls the output of the process
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
  };
  await settle();
  output.log = "";
  seen.length = 0;
  await new Promise<void>((resolve, reject) => {
    const exited = (code: number | null) => reject(new Error(`The service stopped with exit code ${code}\n${output.log}`));
    child.on("exit", exited);
    const ready = (message: any) => {
      if (message.ready !== env.APP_PORT) return;
      child.off("exit", exited);
      child.off("message", ready);
      resolve();
    };
    child.on("message", ready);
    child.send({ main: path.join(dir, "dist/main.js"), env });
  });

  const withClient = async <T>(address: string, headers: Record<string, string>, use: (client: Client) => Promise<T>): Promise<T> => {
    const client = new Client({ name: "storage-mcp-test", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url + address), { requestInit: { headers } }));
    try {
      return await use(client);
    } finally {
      await client.close();
    }
  };
  const post = (address: string, headers: Record<string, string>, body: unknown) =>
    fetch(url + address, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body),
    });
  return {
    host,
    url,
    env,
    seen,
    settle,
    log: async () => {
      await settle();
      return output.log;
    },
    tools: (address: string, headers: Record<string, string>) =>
      withClient(address, headers, async (client) => {
        const { tools } = await client.listTools();
        return tools.map((tool) => tool.name);
      }),
    call: (address: string, headers: Record<string, string>, name: string, args: Json = {}) =>
      withClient(address, headers, async (client) => toolResult((await client.callTool({ name, arguments: args })) as Json)),
    /** One JSON-RPC batch with a call of each tool. The results are in the order of the calls. */
    batch: async (address: string, headers: Record<string, string>, calls: [string, Json][]) => {
      const response = await post(address, headers, calls.map(([name, args], id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })));
      const results = (await response.json()) as Json[];
      return calls.map((_, id) => toolResult(results.find((item) => item.id === id)!.result));
    },
    /** The HTTP status of a tools/list request. */
    listStatus: async (address: string, headers: Record<string, string> = {}) => {
      const { status } = await post(address, headers, { jsonrpc: "2.0", id: 1, method: "tools/list" });
      return status;
    },
    /** The HTTP status of a tools/call request. */
    callStatus: async (address: string, headers: Record<string, string>, name: string, args: Json = {}) => {
      const { status } = await post(address, headers, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      return status;
    },
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        child.once("exit", () => resolve());
        child.kill("SIGKILL");
      }),
  };
}
export type Service = Awaited<ReturnType<typeof startService>>;
