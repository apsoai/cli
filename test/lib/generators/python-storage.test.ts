import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, test } from "@jest/globals";
import { ChildProcess, spawn, spawnSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import type { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";
// eslint-disable-next-line node/no-missing-import -- SDK subpath export
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
// eslint-disable-next-line node/no-missing-import -- SDK subpath export
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import Generate from "../../../src/commands/generate";
import SchemaValidate from "../../../src/commands/schema/validate";

// apsoai/cli#470: hosted storage tools for Python services. Each scenario runs
// the generated service under uvicorn and talks to /mcp with the MCP SDK client.

jest.setTimeout(300_000);

const MIB = 1024 * 1024;
const INVOICES = "6264dc30-276a-4f36-bcec-355c27e69274";
const PAYROLL = "0b9f3a52-7a0e-4d7e-8f0a-3f1b1f0f8a11";
/** The buckets of features/511.feature, with their policies. */
const POLICY_STORAGE = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../../fixtures/storage-policies.json")).toString()
);
/** Bucket name -> bucket ID, for each bucket the storage API has. */
const BUCKET_IDS: Record<string, string> = Object.fromEntries(
  POLICY_STORAGE.buckets.map(({ name }: { name: string }) => [name, name === "invoices" ? INVOICES : crypto.randomUUID()])
);
const API_KEY = "sk_storage_test";
const STORAGE_TOOLS = ["delete_file", "download_file", "list_files", "upload_file"];
const SCOPE = "/workspaces/1/services/2/environments/staging";

// ---------- Python runtime ----------

const REQUIREMENTS = [
  "fastapi==0.170.8",
  "uvicorn==0.58.0",
  "sqlalchemy[asyncio]==2.1.10",
  "httpx==0.29.0",
  "PyJWT[crypto]==2.15.1",
  "mcp==2.4.1",
];
const PROBE = [
  "import cryptography, fastapi, greenlet, httpx, jwt, sqlalchemy, uvicorn",
  "from importlib.metadata import version",
  "major, minor = map(int, version('mcp').split('.')[:2])",
  "assert major == 2 and minor >= 3",
].join("\n");

const works = (python: string) => spawnSync(python, ["-c", PROBE]).status === 0;

/** PYTHON when it has the packages, else a virtual environment kept in the user's cache folder. */
function pythonRuntime(): string {
  if (process.env.PYTHON && works(process.env.PYTHON)) return process.env.PYTHON;
  const base = process.env.PYTHON || "python3";
  const cache = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "apso-cli-tests");
  const hash = crypto.createHash("sha256").update(REQUIREMENTS.join("\n")).digest("hex").slice(0, 16);
  const venv = path.join(cache, "python-storage-" + hash);
  const bin = (dir: string) => path.join(dir, "bin", "python");
  if (works(bin(venv))) return bin(venv);

  const run = (command: string, args: string[]) => {
    const result = spawnSync(command, args, { encoding: "utf8" });
    if (result.status !== 0)
      throw new Error(command + " " + args.join(" ") + " failed.\n" + (result.error?.message ?? result.stderr));
  };
  fs.mkdirSync(cache, { recursive: true });
  // Build beside the final folder, so a second test run never sees half of one.
  const building = fs.mkdtempSync(venv + "-");
  if (spawnSync("uv", ["--version"]).status === 0) {
    run("uv", ["venv", "--quiet", "--allow-existing", "--python", base, building]);
    run("uv", ["pip", "install", "--quiet", "--python", bin(building), ...REQUIREMENTS]);
  } else {
    run(base, ["-m", "venv", building]);
    run(bin(building), ["-m", "pip", "install", "--quiet", ...REQUIREMENTS]);
  }
  try {
    fs.renameSync(building, venv);
  } catch {
    // Another run finished first, or a broken folder is in the way.
    if (works(bin(venv))) fs.rmSync(building, { recursive: true, force: true });
    else {
      fs.rmSync(venv, { recursive: true, force: true });
      fs.renameSync(building, venv);
    }
  }
  if (!works(bin(venv))) throw new Error("The Python test runtime in " + venv + " does not work.");
  return bin(venv);
}

// ---------- storage API stub, and the sign-in provider ----------

/** The sign-in provider's keys: ES256 as k1 and RS256 as k2. The storage API trusts neither. */
const keys = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const rsaKeys = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
/** The key pair of the service environment, which signs its application tokens. */
const storageKeys = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = (key: crypto.KeyObject) =>
  key.export({ type: key.type === "public" ? "spki" : "pkcs8", format: "pem" }).toString();
const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

interface Recorded {
  /** When the request arrived, in seconds. */
  at: number;
  method: string;
  url: string;
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}
interface StoredFile {
  tenant: string;
  /** The bucket ID. */
  bucket: string;
  objectId: string;
  versionId: string;
  name: string;
  mimeType: string;
  bytes: Buffer;
}

let base = "";
let requests: Recorded[] = [];
let files: StoredFile[] = [];
let grants = new Set<string>();
/** Operator session -> canAdminister. A session that is not here is unknown. */
let operators = new Map<string, boolean>();
/** Answers a request in place of the stub when it returns true. */
let override: ((request: Recorded, response: http.ServerResponse) => boolean) | undefined;

const issuer = () => base + "/auth";

/** A signed-in user's token. An RSA key signs it with RS256, a P-256 key with ES256. */
function userToken(tenant?: string, claims: Record<string, unknown> = {}, key = keys.privateKey): string {
  const payload = {
    iss: issuer(),
    sub: "user_1",
    exp: Math.floor(Date.now() / 1000) + 600,
    orgId: tenant,
    ...claims,
  };
  const header = key.asymmetricKeyType === "rsa" ? { alg: "RS256", kid: "k2" } : { alg: "ES256", kid: "k1" };
  const text = base64url({ typ: "JWT", ...header }) + "." + base64url(payload);
  const signature = crypto.sign("sha256", Buffer.from(text), { key, dsaEncoding: "ieee-p1363" });
  return text + "." + signature.toString("base64url");
}

/** The claims of an ES256 token that the storage signing key signed. */
function verified(token: string): Record<string, unknown> | undefined {
  const [header, payload, signature] = token.split(".");
  if (JSON.parse(Buffer.from(header, "base64url").toString()).alg !== "ES256") return undefined;
  const valid = crypto.verify(
    "sha256",
    Buffer.from(header + "." + payload),
    { key: storageKeys.publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature ?? "", "base64url")
  );
  return valid ? JSON.parse(Buffer.from(payload, "base64url").toString()) : undefined;
}

/** The credential of a request, when it has the ApsoApplication scheme. */
const applicationToken = (request: Recorded) =>
  /^ApsoApplication (\S+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "";

const json = (response: http.ServerResponse, status: number, body: unknown) =>
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

/** The storage API: verifies the credential, service, environment, tenant, bucket and grant of each request. */
// eslint-disable-next-line complexity -- one route per operation
function storageApi(request: Recorded, response: http.ServerResponse): unknown {
  const refuse = (status: number) => json(response, status, { message: "refused" });
  const scope = /^\/workspaces\/(\d+)\/services\/(\d+)\/environments\/(\w+)\/(.*)$/.exec(request.path);
  if (!scope) return refuse(404);
  const [, workspace, service, environment, rest] = scope;
  const [scheme, credential] = (request.headers.authorization ?? "").split(" ");

  const target = /^tenants\/([^/]+)\/storage\/buckets\/([^/]+)\/objects(?:\/([^/]+)(\/.*)?)?$/.exec(rest);
  const link = target?.[4] === "/links" && request.method === "POST";
  if (rest === "storage/buckets" || link) {
    const canAdminister = scheme === "Bearer" ? operators.get(credential) : undefined;
    if (canAdminister === undefined) return refuse(401);
    if (rest === "storage/buckets") return json(response, 200, { buckets: [], canAdminister });
    if (!canAdminister) return refuse(403);
    const { version, expiresIn } = JSON.parse(request.body.toString());
    if (!files.some((f) => f.versionId === version && f.objectId === target![3])) return refuse(404);
    return json(response, 200, { url: "https://apso.example/storage/links/opaque", expiresIn });
  }

  const claims = scheme === "ApsoApplication" ? verified(credential) : undefined;
  if (
    !claims ||
    workspace !== "1" ||
    claims.iss !== "apso:service:" + service + ":" + environment ||
    claims.aud !== "apso-storage" ||
    claims.serviceId !== service ||
    claims.environmentId !== environment ||
    !(Number(claims.exp) > request.at && Number(claims.exp) <= request.at + 60)
  )
    return refuse(401);
  if (!target) return refuse(404);
  const [, encodedTenant, bucket, objectId, action] = target;
  const tenant = decodeURIComponent(encodedTenant);
  if (claims.tenantId !== tenant || !Object.values(BUCKET_IDS).includes(bucket) || tenant !== "default") return refuse(404);
  const own = files.filter((f) => f.tenant === tenant && f.bucket === bucket);

  if (request.method === "GET" && !objectId) {
    if (!grants.has("list")) return refuse(403);
    const found = own.filter((f) => f.name.includes(request.query.get("filter") ?? ""));
    return json(response, 200, {
      objects: found.map((f) => ({ id: f.objectId, name: f.name, versionId: f.versionId })),
      count: found.length,
      hasMore: false,
      nextCursor: null,
    });
  }
  if (request.method === "POST" && !objectId) {
    if (!grants.has("upload")) return refuse(403);
    if (Number(request.headers["x-file-size"]) !== request.body.length) return refuse(400);
    const file = {
      tenant,
      bucket,
      objectId: crypto.randomUUID(),
      versionId: crypto.randomUUID(),
      name: request.query.get("name")!,
      mimeType: String(request.headers["x-file-content-type"]),
      bytes: request.body,
    };
    files.push(file);
    return json(response, 200, {
      object: { id: file.objectId, versionId: file.versionId, name: file.name, size: file.bytes.length },
    });
  }
  if (request.method === "GET" && !action) {
    const file = own.find((f) => f.objectId === objectId);
    if (!file) return refuse(404);
    if (!grants.has("metadata")) return refuse(403);
    return json(response, 200, { object: { id: file.objectId, name: file.name, versionId: file.versionId } });
  }
  if (request.method === "GET") {
    const file = own.find((f) => f.objectId === objectId && action === "/versions/" + f.versionId + "/download");
    if (!file) return refuse(404);
    if (!grants.has("download")) return refuse(403);
    return response.writeHead(200, { "content-type": file.mimeType }).end(file.bytes);
  }
  if (request.method === "DELETE") {
    const file = own.find((f) => f.objectId === objectId && f.versionId === request.query.get("version"));
    if (!file) return refuse(404);
    if (!grants.has("remove")) return refuse(403);
    files.splice(files.indexOf(file), 1);
    return json(response, 200, { success: true });
  }
  return refuse(405);
}

const stub = http.createServer((incoming, response) => {
  const chunks: Buffer[] = [];
  incoming.on("data", (chunk) => chunks.push(chunk));
  incoming.on("end", () => {
    const url = incoming.url ?? "";
    if (url === "/jwks.json")
      return json(response, 200, {
        keys: [
          { ...keys.publicKey.export({ format: "jwk" }), kid: "k1", alg: "ES256", use: "sig" },
          { ...rsaKeys.publicKey.export({ format: "jwk" }), kid: "k2", alg: "RS256", use: "sig" },
        ],
      });
    const [route, query] = url.split("?");
    const request = {
      at: Date.now() / 1000,
      method: incoming.method ?? "",
      url,
      path: route,
      query: new URLSearchParams(query),
      headers: incoming.headers,
      body: Buffer.concat(chunks),
    };
    requests.push(request);
    if (!override?.(request, response)) storageApi(request, response);
  });
});

const store = (file: Partial<StoredFile> = {}): StoredFile => {
  const stored = {
    tenant: "default",
    bucket: INVOICES,
    objectId: crypto.randomUUID(),
    versionId: crypto.randomUUID(),
    name: "a.bin",
    mimeType: "application/octet-stream",
    bytes: Buffer.from([0, 255, 128]),
    ...file,
  };
  files.push(stored);
  return stored;
};

// ---------- generated project ----------

const EACH_OPERATION = ["upload", "list", "download", "remove"];
const STORAGE = {
  buckets: [
    {
      name: "invoices",
      public: false,
      versioning: true,
      policies: [{ operations: EACH_OPERATION, condition: { type: "signed-in" } }],
    },
  ],
};
const item = (options = {}) => ({ name: "Item", fields: [{ name: "title", type: "text" }], ...options });
const authBlock = (origin = base) => ({
  provider: "jwt",
  jwt: { issuer: origin + "/auth", jwksUri: origin + "/jwks.json", algorithms: ["ES256"] },
  claims: { workspaceId: "orgId" },
});

const projects: string[] = [];

function writeSchema(root: string, schema: Record<string, unknown>): void {
  fs.writeFileSync(
    path.join(root, ".apsorc"),
    JSON.stringify({
      version: 2,
      rootFolder: "app",
      language: "python",
      apiType: "rest",
      relationships: [],
      auth: authBlock(),
      storage: STORAGE,
      entities: [item()],
      ...schema,
    })
  );
}

function createProject(schema: Record<string, unknown> = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apso-storage-"));
  projects.push(root);
  fs.mkdirSync(path.join(root, "app"));
  fs.writeFileSync(path.join(root, "app/__init__.py"), "");
  fs.copyFileSync(path.join(__dirname, "../../fixtures/python/storage-mcp.py"), path.join(root, "app/main.py"));
  fs.writeFileSync(
    path.join(root, "app/database.py"),
    [
      "from sqlalchemy.orm import DeclarativeBase",
      "",
      "",
      "class Base(DeclarativeBase):",
      "    pass",
      "",
      "",
      "async def get_db():",
      "    yield None",
      "",
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(root, "pyproject.toml"),
    '[project]\nname = "fixture"\ndependencies = [\n    "fastapi",\n]\n'
  );
  writeSchema(root, schema);
  return root;
}

/** Runs a command in the project and returns what it printed and how it ended. */
async function inProject(root: string, run: () => Promise<unknown>) {
  const cwd = process.cwd();
  // A command that fails sets this, and jest would then exit 1 with every test passed.
  const { exitCode } = process;
  let output = "";
  const capture = (...args: unknown[]) => {
    output += args.join(" ") + "\n";
  };
  const write = (chunk: unknown) => {
    output += String(chunk);
    return true;
  };
  const spies = [
    jest.spyOn(console, "log").mockImplementation(capture),
    jest.spyOn(console, "warn").mockImplementation(capture),
    // A command prints its warnings here.
    jest.spyOn(console, "error").mockImplementation(capture),
    jest.spyOn(process.stdout, "write").mockImplementation(write as never),
    jest.spyOn(process.stderr, "write").mockImplementation(write as never),
  ];
  let error: (Error & { oclif?: { exit?: number } }) | undefined;
  try {
    process.chdir(root);
    await run();
  } catch (error_) {
    error = error_ as Error;
  } finally {
    process.chdir(cwd);
    process.exitCode = exitCode;
    for (const spy of spies) spy.mockRestore();
  }
  return { output, error };
}

async function generate(root: string): Promise<string> {
  const { output, error } = await inProject(root, () => Generate.run(["--skip-format"]));
  if (error) throw error;
  return output;
}

/** The project's files by path, without the .apso folder (its manifest names the CLI version). */
function projectFiles(root: string, dir = ""): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const relative = path.posix.join(dir, entry.name);
    if ([".apso", ".apsorc", "__pycache__"].includes(entry.name)) continue;
    if (entry.isDirectory()) Object.assign(found, projectFiles(root, relative));
    else found[relative] = fs.readFileSync(path.join(root, relative), "utf8");
  }
  return found;
}

// ---------- running service ----------

let python = "";
const running = new Set<ChildProcess>();

const binding = (changes: Record<string, unknown> = {}) =>
  JSON.stringify({
    apiUrl: base,
    workspaceId: "1",
    serviceId: "2",
    environment: "staging",
    buckets: { invoices: INVOICES },
    ...changes,
  });

/** The environment of a service that has each bucket of features/511.feature. */
const POLICY_ENV = {
  get APSO_STORAGE_CONFIG() {
    return binding({ buckets: BUCKET_IDS });
  },
};

interface Service {
  url: string;
  log: () => string;
  stop: () => Promise<void>;
}

async function start(root: string, env: Record<string, string | undefined> = {}): Promise<Service> {
  const child = spawn(python, ["-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "0"], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      APSO_API_KEY: API_KEY,
      APSO_STORAGE_CONFIG: binding(),
      APSO_STORAGE_SIGNING_KEY: pem(storageKeys.privateKey),
      ...env,
    },
  });
  running.add(child);
  let log = "";
  const exited = new Promise<void>((resolve) => {
    child.on("close", () => {
      running.delete(child);
      resolve();
    });
  });
  const url = await new Promise<string>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      log += chunk.toString();
      const listening = /Uvicorn running on (http:\/\/[\d.:]+)/.exec(log);
      if (listening) resolve(listening[1]);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("error", reject);
    child.on("close", () => reject(new Error("The service stopped.\n" + log)));
  });
  return {
    url,
    log: () => log,
    stop: async () => {
      child.kill();
      await exited;
    },
  };
}

interface ToolResult {
  isError: boolean;
  text: string;
  /** The result's JSON; only read for a result that is not an error. */
  json: any;
}

interface Connection {
  tools: () => Promise<{ name: string; inputSchema: any; annotations?: any }[]>;
  /** The names of the tools, sorted. */
  names: () => Promise<string[]>;
  call: (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;
}

const clients: Client[] = [];

async function connect(service: Service, headers: Record<string, string>, address = "/mcp"): Promise<Connection> {
  const client = new Client({ name: "storage-test", version: "1" });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(service.url + address), { requestInit: { headers } }));
  const tools = async () => {
    const listed = await client.listTools();
    return listed.tools;
  };
  return {
    tools,
    names: async () => {
      const listed = await tools();
      return listed.map((tool) => tool.name).sort();
    },
    call: async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const content = result.content as { type: string; text: string }[];
      expect(content).toHaveLength(1);
      const { text } = content[0];
      return {
        isError: result.isError === true,
        text,
        get json() {
          return JSON.parse(text);
        },
      };
    },
  };
}

/** The sorted names of the tools these credentials list at /mcp. */
const toolNames = async (from: Service, headers: Record<string, string>) => {
  const mcp = await connect(from, headers);
  return mcp.names();
};

/** The Base64 lines of a key, each of which would show a part of it. */
const pemBody = (key: crypto.KeyObject) =>
  pem(key)
    .split("\n")
    .filter((line) => line && !line.startsWith("-----"));

/** The lines a service logged about storage tools that are off. */
const offLines = (from: Service) =>
  from
    .log()
    .split("\n")
    .filter((line) => line.includes("storage tools are off"));
const offLine = (...names: string[]) =>
  "[apso] The storage tools are off. Absent, not valid or without a bucket from .apsorc: " + names.join(", ");

const signedIn = (tenant?: string, operator?: string) => ({
  authorization: "Bearer " + userToken(tenant),
  ...(operator ? { "x-apso-operator-token": operator } : {}),
});

const upload = (bytes: Buffer, changes: Record<string, unknown> = {}) => ({
  bucket: "invoices",
  name: "a.bin",
  mimeType: "application/octet-stream",
  contentBase64: bytes.toString("base64"),
  attemptId: crypto.randomUUID(),
  ...changes,
});
const selected = (file: StoredFile) => ({ bucket: "invoices", objectId: file.objectId, versionId: file.versionId });

/** The Background's service: storage, sign-in, and no entity with mcp. */
let project = "";
let service: Service;
/** The Background's service of features/511.feature. */
let policyService: Service;

beforeAll(async () => {
  python = pythonRuntime();
  await new Promise<void>((resolve) => {
    stub.listen(0, "127.0.0.1", resolve);
  });
  base = "http://127.0.0.1:" + (stub.address() as AddressInfo).port;
  project = createProject();
  await generate(project);
  service = await start(project);
  const policyProject = createProject({ storage: POLICY_STORAGE });
  await generate(policyProject);
  policyService = await start(policyProject, POLICY_ENV);
}, 600_000);

beforeEach(() => {
  requests = [];
  files = [];
  grants = new Set(["upload", "download", "list", "remove", "metadata"]);
  operators = new Map([["operator-1", true]]);
  override = undefined;
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

afterAll(async () => {
  for (const child of running) child.kill();
  stub.closeAllConnections();
  await new Promise((resolve) => {
    stub.close(resolve);
  });
  for (const root of projects) fs.rmSync(root, { recursive: true, force: true });
});

test("[470.1] uploads and downloads a file through hosted MCP", async () => {
  grants = new Set(["upload", "download"]);
  const headers = signedIn("1");
  const mcp = await connect(service, headers);
  const args = upload(Buffer.from([0, 255, 128]));

  const uploaded = await mcp.call("upload_file", args);
  expect(uploaded.isError).toBe(false);
  const { id: objectId, versionId } = uploaded.json.object;
  const downloaded = await mcp.call("download_file", { bucket: "invoices", objectId, versionId });
  expect(downloaded.isError).toBe(false);
  expect([...Buffer.from(downloaded.json.contentBase64, "base64")]).toEqual([0, 255, 128]);
  expect(downloaded.json.mimeType).toBe("application/octet-stream");

  const objects = SCOPE + "/tenants/default/storage/buckets/" + INVOICES + "/objects";
  expect(requests.map((r) => r.method + " " + r.url)).toEqual([
    "POST " + objects + "?name=a.bin",
    "GET " + objects + "/" + objectId + "/versions/" + versionId + "/download",
  ]);
  expect(requests[0].headers).toMatchObject({
    "content-type": "application/octet-stream",
    "x-file-content-type": "application/octet-stream",
    "x-file-size": "3",
    "x-upload-attempt-id": args.attemptId,
  });
  for (const request of requests) {
    expect(verified(applicationToken(request))).toMatchObject({ sub: "user_1", tenantId: "default" });
    expect(applicationToken(request)).not.toBe(headers.authorization.slice("Bearer ".length));
  }
});

test("[470.2] lists the storage tools when storage is enabled", async () => {
  const mcp = await connect(service, { ...signedIn("1"), cookie: "session=private" });
  const tools = await mcp.tools();
  expect(tools.map((tool) => tool.name).sort()).toEqual(STORAGE_TOOLS);
  for (const tool of tools) {
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect(tool.inputSchema.required).toContain("bucket");
  }
  const hints = tools.map((t) => [t.name, t.annotations.readOnlyHint, t.annotations.destructiveHint]);
  expect(hints.sort()).toEqual([
    ["delete_file", false, true],
    ["download_file", true, false],
    ["list_files", true, false],
    ["upload_file", false, false],
  ]);

  const own = [store(), store({ name: "b.bin" })];
  store({ tenant: "2" });
  const listed = await mcp.call("list_files", { bucket: "invoices" });
  expect(listed.json.objects.map((o: any) => [o.id, o.versionId])).toEqual(own.map((f) => [f.objectId, f.versionId]));
  expect(requests[0].url).toMatch(/\/objects\?limit=50$/);
  expect(requests[0].headers.cookie).toBeUndefined();

  await mcp.call("list_files", { bucket: "invoices", limit: 2, cursor: "a+b", filter: "x&y" });
  expect(Object.fromEntries(requests[1].query)).toEqual({ limit: "2", cursor: "a+b", filter: "x&y" });
});

test("[470.3] rejects a caller without the required storage grant", async () => {
  const file = store();
  const mcp = await connect(service, signedIn("1"));
  const operations: [string, string, Record<string, unknown>][] = [
    ["upload", "upload_file", upload(Buffer.from("x"))],
    ["download", "download_file", selected(file)],
    ["list", "list_files", { bucket: "invoices" }],
    ["remove", "delete_file", selected(file)],
  ];
  for (const [grant, tool, args] of operations) {
    grants = new Set(["upload", "download", "list", "remove"].filter((g) => g !== grant));
    // eslint-disable-next-line no-await-in-loop -- the stub's grants change for each call
    expect(await mcp.call(tool, args)).toMatchObject({ isError: true, text: "Storage returned HTTP 403." });
  }
  expect(requests).toHaveLength(4);
  expect(files).toEqual([file]);
});

test("[470.4] uses one storage tenant for the users of each organization", async () => {
  const file = store();
  for (const organization of ["1", "2"]) {
    // eslint-disable-next-line no-await-in-loop -- one caller at a time
    const user = await connect(service, signedIn(organization));
    // eslint-disable-next-line no-await-in-loop
    expect(await user.call("download_file", selected(file))).toMatchObject({ isError: false });
  }
  expect(requests.map((r) => r.path.startsWith(SCOPE + "/tenants/default/"))).toEqual([true, true]);
  const mcp = await connect(service, signedIn("2"));
  const named = await mcp.call("list_files", { bucket: "invoices", tenant: "1" });
  expect(named.isError).toBe(true);
  expect(named.text).toContain("tenant");
  expect(requests).toHaveLength(2);
  expect(files).toEqual([file]);
});

test("[470.5] rejects access to another provisioned service", async () => {
  const otherKeys = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const other = await start(project, { APSO_STORAGE_SIGNING_KEY: pem(otherKeys.privateKey) });
  const mcp = await connect(other, signedIn("1"));
  expect(await mcp.call("list_files", { bucket: "invoices" })).toMatchObject({
    isError: true,
    text: "Storage returned HTTP 401.",
  });
  expect(requests).toHaveLength(1);
  const undeclared = await mcp.call("list_files", { bucket: "payroll" });
  expect(undeclared.isError).toBe(true);
  expect(undeclared.text).toContain("bucket");
  expect(requests).toHaveLength(1);
  await other.stop();
});

test("[470.6] omits create_file_link when the platform refuses the operator", async () => {
  expect(await toolNames(service, signedIn("1"))).toEqual(STORAGE_TOOLS);
  expect(requests).toEqual([]);

  const mcp = await connect(service, signedIn("1", "operator-1"));
  const answers: [number, unknown][] = [
    [401, { canAdminister: true }],
    [404, { canAdminister: true }],
    [503, { canAdminister: true }],
    [200, { canAdminister: false }],
    [200, { canAdminister: "true" }],
    [200, [true]],
  ];
  for (const [status, body] of answers) {
    override = (_request, response) => Boolean(json(response, status, body));
    // eslint-disable-next-line no-await-in-loop -- the stub's answer changes for each list
    expect(await mcp.names()).toEqual(STORAGE_TOOLS);
  }
  expect(requests.map((r) => r.method + " " + r.url)).toEqual(
    answers.map(() => "GET " + SCOPE + "/storage/buckets")
  );
});

test("[470.7] creates a file link after platform authorization", async () => {
  const file = store();
  const mcp = await connect(service, signedIn("1", "operator-1"));
  expect(await mcp.names()).toEqual(["create_file_link", ...STORAGE_TOOLS]);
  requests = [];
  const link = await mcp.call("create_file_link", { ...selected(file), expiresIn: 3600 });
  expect(link.isError).toBe(false);
  expect(link.json).toEqual({ url: "https://apso.example/storage/links/opaque", expiresIn: 3600 });
  expect(requests).toHaveLength(1);
  expect(requests[0].path).toBe(
    SCOPE + "/tenants/default/storage/buckets/" + INVOICES + "/objects/" + file.objectId + "/links"
  );
  expect(requests[0].headers.authorization).toBe("Bearer operator-1");
  expect(JSON.parse(requests[0].body.toString())).toEqual({ version: file.versionId, expiresIn: 3600 });
});

test("[470.8] refuses a link after the operator loses access", async () => {
  const file = store();
  const mcp = await connect(service, signedIn("1", "operator-1"));
  expect(await mcp.names()).toContain("create_file_link");
  operators.set("operator-1", false);
  expect(await mcp.call("create_file_link", selected(file))).toMatchObject({
    isError: true,
    text: "Storage returned HTTP 403.",
  });
  requests = [];
  const plain = await connect(service, signedIn("1"));
  expect(await plain.call("create_file_link", selected(file))).toMatchObject({
    isError: true,
    text: "Unknown tool create_file_link",
  });
  expect(requests).toEqual([]);
});

test("[470.9] deletes only the selected file version", async () => {
  const v1 = store();
  const v2 = store({ objectId: v1.objectId, bytes: Buffer.from([7, 0, 200]) });
  const mcp = await connect(service, signedIn("1"));
  expect(await mcp.call("delete_file", selected(v1))).toMatchObject({ isError: false, text: '{"success": true}' });
  expect(requests.map((r) => r.method + " " + r.url)).toEqual([
    "DELETE " + SCOPE + "/tenants/default/storage/buckets/" + INVOICES + "/objects/" + v1.objectId + "?version=" + v1.versionId,
  ]);
  expect(await mcp.call("download_file", selected(v1))).toMatchObject({ isError: true });
  const kept = await mcp.call("download_file", selected(v2));
  expect([...Buffer.from(kept.json.contentBase64, "base64")]).toEqual([7, 0, 200]);
});

test("[470.10] rejects a delete without one explicit version", async () => {
  const file = store();
  const mcp = await connect(service, signedIn("1"));
  const withoutVersion = { bucket: "invoices", objectId: file.objectId };
  for (const args of [withoutVersion, { ...withoutVersion, versionId: "all" }]) {
    // eslint-disable-next-line no-await-in-loop -- one call at a time
    const result = await mcp.call("delete_file", args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("versionId");
  }
  expect(requests).toEqual([]);
  expect(files).toEqual([file]);
});

test("[470.11] retains storage tools after regeneration", async () => {
  const root = createProject();
  await generate(root);
  const first = projectFiles(root);
  await generate(root);
  expect(projectFiles(root)).toEqual(first);
  expect(first["app/main.py"].match(/^mount_mcp\(app\)$/gm)).toHaveLength(1);
  expect(first["app/autogen/storage.py"]).toContain('"invoices"');
  expect(first["pyproject.toml"]).toContain("mcp>=2.3,<3");
  const restarted = await start(root);
  expect(await toolNames(restarted, signedIn("1"))).toEqual(STORAGE_TOOLS);
  await restarted.stop();
});

test("[470.12] preserves generated services without storage", async () => {
  // A fixed issuer, so the digests do not depend on this run. The snapshot holds
  // the output of the commit before storage; a template change updates it with -u.
  const schema = {
    auth: authBlock("https://issuer.example.com"),
    entities: [item({ mcp: true }), { name: "Note", fields: [{ name: "body", type: "text" }] }],
  };
  const root = createProject({ ...schema, storage: undefined });
  await generate(root);
  const before = projectFiles(root);
  expect(before).not.toHaveProperty(["app/autogen/storage.py"]);
  const digests = Object.entries(before).map(([file, content]) => [
    file,
    crypto.createHash("sha256").update(content).digest("hex"),
  ]);
  expect(Object.fromEntries(digests)).toMatchSnapshot();

  writeSchema(root, schema);
  await generate(root);
  expect(projectFiles(root)).toHaveProperty(["app/autogen/storage.py"]);
  writeSchema(root, { ...schema, storage: undefined });
  await generate(root);
  expect(projectFiles(root)).toEqual(before);
});

test("[470.13] keeps operator sessions out of generated code and service configuration", async () => {
  const root = createProject();
  await generate(root);
  const custom = await start(root, { TEST_CUSTOM_TOOL: "show_request" });
  const file = store();
  operators.set("operator-secret", true);
  const headers = signedIn("1", "operator-secret");
  const mcp = await connect(custom, headers);
  expect(await mcp.call("create_file_link", selected(file))).toMatchObject({ isError: false });

  const received = await mcp.call("show_request");
  expect(received.json.headers.authorization).toBe(headers.authorization);
  expect(received.json.headers).not.toHaveProperty("x-apso-operator-token");
  expect(received.text).not.toContain("operator-secret");

  expect(await toolNames(custom, signedIn("1"))).not.toContain("create_file_link");
  const written = projectFiles(root);
  expect(written).toHaveProperty(["pyproject.toml"]);
  expect(JSON.stringify(written)).not.toContain("operator-secret");
  await custom.stop();
  expect(custom.log()).toContain('"mcpTool":"create_file_link"');
  expect(custom.log()).not.toContain("operator-secret");
  expect(custom.log()).not.toContain(headers.authorization.slice("Bearer ".length));
});

test("[470.14] omits storage tools for an API key caller", async () => {
  const root = createProject({ entities: [item({ mcp: true })] });
  await generate(root);
  const mixed = await start(root);
  const internal = await connect(mixed, { "x-api-key": API_KEY, "x-apso-operator-token": "operator-1" }, "/mcp/internal");
  expect(await internal.names()).toEqual(["create_item", "delete_item", "get_item", "list_items", "update_item"]);
  expect(await internal.call("list_files", { bucket: "invoices" })).toMatchObject({
    isError: true,
    text: "Unknown tool list_files",
  });
  expect(requests).toEqual([]);
  // The same service gives a signed-in user both kinds of tool.
  expect(await toolNames(mixed, signedIn("1"))).toEqual(expect.arrayContaining(["list_items", "list_files"]));
  await mixed.stop();
});

test("[470.15] omits storage tools when the storage binding is absent or invalid", async () => {
  const root = createProject({ entities: [item({ mcp: ["read"] })] });
  await generate(root);
  for (const config of [undefined, "{private", binding({ apiUrl: "http://example.org" })]) {
    // eslint-disable-next-line no-await-in-loop -- one service at a time
    const unbound = await start(root, { APSO_STORAGE_CONFIG: config });
    // eslint-disable-next-line no-await-in-loop
    const mcp = await connect(unbound, signedIn("1", "operator-1"));
    // eslint-disable-next-line no-await-in-loop
    expect([config, await mcp.names()]).toEqual([config, ["get_item", "list_items"]]);
    // eslint-disable-next-line no-await-in-loop
    expect(await mcp.call("list_files", { bucket: "invoices" })).toMatchObject({ text: "Unknown tool list_files" });
    // eslint-disable-next-line no-await-in-loop
    await unbound.stop();
    expect(offLines(unbound)).toEqual([offLine("APSO_STORAGE_CONFIG")]);
    expect(unbound.log()).not.toContain("private");
  }
  expect(requests).toEqual([]);
});

test("the storage binding accepts only the values the platform writes", () => {
  const values = {
    accepted: [
      binding(),
      binding({ apiUrl: "https://api.example.org/" }),
      binding({ apiUrl: "http://localhost:3000" }),
      binding({ apiUrl: "http://[::1]:3000" }),
    ],
    refused: [
      "[]",
      binding({ apiUrl: "ftp://localhost" }),
      binding({ apiUrl: "https://user:pw@example.org" }),
      binding({ apiUrl: "https://example.org/base" }),
      binding({ apiUrl: "https://example.org/?q=1" }),
      binding({ apiUrl: "https://example.org#a" }),
      binding({ apiUrl: "https://example.org:port" }),
      binding({ apiUrl: "https:///" }),
      binding({ workspaceId: 1 }),
      binding({ workspaceId: "1\n" }),
      binding({ serviceId: "0" }),
      binding({ environment: "dev" }),
      binding({ buckets: [INVOICES] }),
      binding({ buckets: { invoices: INVOICES.toUpperCase() } }),
    ],
  };
  const script = [
    "import json, sys",
    "from app.autogen.storage import _read_binding",
    "values = json.loads(sys.argv[1])",
    "assert [v for v in values['accepted'] if _read_binding(v) is None] == []",
    "assert [v for v in values['refused'] if _read_binding(v) is not None] == []",
  ].join("\n");
  const result = spawnSync(python, ["-c", script, JSON.stringify(values)], { cwd: project, encoding: "utf8" });
  expect(result.status === 0 ? "" : result.stderr).toBe("");
});

test("[470.16] rejects an entity tool that has a storage tool name", async () => {
  const root = createProject({ entities: [item({ name: "File", mcp: true })] });
  const before = projectFiles(root);
  const generated = await inProject(root, () => Generate.run(["--skip-format"]));
  expect(generated.error?.oclif?.exit).toBe(1);
  expect(projectFiles(root)).toEqual(before);
  const checked = await inProject(root, () => SchemaValidate.run(["--local"]));
  expect(checked.error).toBeDefined();
  for (const text of [generated.error!.message, checked.output])
    for (const name of ["File", "list_files", "delete_file"]) expect(text).toContain(name);
});

test("[470.17] limits a file transfer to 1 MiB", async () => {
  const mcp = await connect(service, signedIn("1"));
  const bytes = crypto.randomBytes(MIB);
  expect(await mcp.call("upload_file", upload(bytes))).toMatchObject({ isError: false });
  expect(files[0].bytes.equals(bytes)).toBe(true);
  const largest = await mcp.call("download_file", selected(files[0]));
  expect(Buffer.from(largest.json.contentBase64, "base64").equals(bytes)).toBe(true);

  requests = [];
  const tooLarge = await mcp.call("upload_file", upload(Buffer.alloc(MIB + 1)));
  expect(tooLarge.isError).toBe(true);
  expect(tooLarge.text).toContain("1 MiB");
  expect(requests).toEqual([]);
  const refused = await mcp.call("download_file", selected(store({ bytes: Buffer.alloc(MIB + 1) })));
  expect(refused.isError).toBe(true);
  expect(refused.text).toContain("1 MiB");
});

test("[470.18] generates no storage tools without an auth block", async () => {
  // File would clash with list_files, but no storage tool exists here.
  const root = createProject({ auth: undefined, entities: [item({ name: "File" })] });
  const output = await generate(root);
  expect(output).toMatch(/storage tools need an auth block/i);
  const written = projectFiles(root);
  expect(written).toHaveProperty(["app/autogen/auth.py"]);
  expect(written).not.toHaveProperty(["app/autogen/storage.py"]);
  expect(written).not.toHaveProperty(["app/autogen/mcp.py"]);
  expect(written["app/main.py"]).not.toContain("mount_mcp(app)");
});

test("[470.19] accepts a storage call without a tenant claim", async () => {
  const mcp = await connect(service, signedIn());
  expect(await mcp.call("list_files", { bucket: "invoices" })).toMatchObject({ isError: false });
  expect(requests.map((r) => r.path.startsWith(SCOPE + "/tenants/default/"))).toEqual([true]);
});

test("[470.20] stops startup when a custom route uses a storage tool name", async () => {
  for (const config of [binding(), undefined])
    // eslint-disable-next-line no-await-in-loop -- one service at a time
    await expect(start(project, { TEST_CUSTOM_TOOL: "upload_file", APSO_STORAGE_CONFIG: config })).rejects.toThrow(
      /RuntimeError: .*GET \/custom.*upload_file/
    );
});

test("[470.21] returns a storage failure without private data", async () => {
  const headers = signedIn("1");
  const mcp = await connect(service, headers);
  const logged = service.log().length;
  const failures: [string, (response: http.ServerResponse) => unknown][] = [
    ["Storage returned HTTP 302.", (r) => r.writeHead(302, { location: base + "/private-location" }).end("private-body")],
    ["Storage returned HTTP 503.", (r) => json(r, 503, { message: "private-body", code: "private code" })],
    ["Storage returned HTTP 503.", (r) => json(r, 503, { code: "TOO_LONG", message: "private-body".repeat(2000) })],
    ["Storage returned HTTP 201.", (r) => json(r, 201, { message: "private-body" })],
    ["Storage request failed.", (r) => r.destroy()],
    ["Storage request failed.", (r) => r.writeHead(200).end("private-body")],
  ];
  for (const [text, answer] of failures) {
    requests = [];
    override = (_request, response) => {
      answer(response);
      return true;
    };
    // eslint-disable-next-line no-await-in-loop -- the stub's answer changes for each call
    const result = await mcp.call("list_files", { bucket: "invoices", filter: "private-query" });
    expect(result).toMatchObject({ isError: true, text });
    expect(requests).toHaveLength(1);
  }
  override = (_request, response) => Boolean(json(response, 403, { code: "STORAGE_DISABLED", message: "private-body" }));
  expect(await mcp.call("upload_file", upload(Buffer.from("x")))).toMatchObject({
    isError: true,
    text: "Storage returned HTTP 403 (STORAGE_DISABLED).",
  });
  const log = service.log().slice(logged);
  expect(log).toContain('"mcpTool":"list_files"');
  expect(log).not.toContain("private");
  expect(log).not.toContain(headers.authorization.slice("Bearer ".length));
});

test("[470.22] rejects invalid tool arguments before a storage request", async () => {
  const file = store();
  const mcp = await connect(service, signedIn("1", "operator-1"));
  const content = Buffer.from("x");
  const invalid: [string, string, Record<string, unknown>][] = [
    ["limit", "list_files", { bucket: "invoices", limit: true }],
    ["limit", "list_files", { bucket: "invoices", limit: 1001 }],
    ["cursor", "list_files", { bucket: "invoices", cursor: 7 }],
    ["expiresIn", "create_file_link", { ...selected(file), expiresIn: 0 }],
    ["expiresIn", "create_file_link", { ...selected(file), expiresIn: true }],
    ["objectId", "create_file_link", { ...selected(file), objectId: "ABCDEF00-276A-4F36-BCEC-355C27E69274" }],
    ["attemptId", "upload_file", upload(content, { attemptId: "1" })],
    ["mimeType", "upload_file", upload(content, { mimeType: "text/plain\r\nx-private: 1" })],
    ["mimeType", "upload_file", upload(content, { mimeType: "text/plain\n" })],
    ["mimeType", "upload_file", upload(content, { mimeType: "text/plain; charset=utf-8" })],
    ["contentBase64", "upload_file", upload(content, { contentBase64: "eA==\n" })],
    ...["", "a/../b", "./a", "a//b", "a\\b", "a%2Fb", "a\u0000b", "a\u0085b"].map(
      (name): [string, string, Record<string, unknown>] => ["name", "upload_file", upload(content, { name })]
    ),
  ];
  for (const [argument, tool, args] of invalid) {
    // eslint-disable-next-line no-await-in-loop -- one call at a time
    const result = await mcp.call(tool, args);
    expect([argument, result.isError, result.text.startsWith(argument + " ")]).toEqual([argument, true, true]);
  }
  expect(requests).toEqual([]);
});

test("[470.23] uses only the buckets that .apsorc declares", async () => {
  const both = await start(project, {
    APSO_STORAGE_CONFIG: binding({ buckets: { payroll: PAYROLL, invoices: INVOICES } }),
  });
  const mcp = await connect(both, signedIn("1", "operator-1"));
  const tools = await mcp.tools();
  expect(tools).toHaveLength(5);
  for (const tool of tools) expect(tool.inputSchema.properties.bucket.enum).toEqual(["invoices"]);
  await both.stop();

  const other = await start(project, { APSO_STORAGE_CONFIG: binding({ buckets: { payroll: PAYROLL } }) });
  expect(await toolNames(other, signedIn("1", "operator-1"))).toEqual([]);
  await other.stop();
});

test("[470.24] keeps the tenant claim of the user out of the storage path", async () => {
  for (const tenant of ["1/storage?x", "..", "."]) {
    requests = [];
    // eslint-disable-next-line no-await-in-loop -- one caller at a time
    const mcp = await connect(service, signedIn(tenant));
    // eslint-disable-next-line no-await-in-loop
    expect(await mcp.call("list_files", { bucket: "invoices" })).toMatchObject({ isError: false });
    expect(requests.map((r) => r.path)).toEqual([SCOPE + "/tenants/default/storage/buckets/" + INVOICES + "/objects"]);
  }
});

test("[493.1] uses the file tools when the sign-in key differs from the storage signing key", async () => {
  const mcp = await connect(service, signedIn("1"));
  const uploaded = await mcp.call("upload_file", upload(Buffer.from([0, 255, 128])));
  expect(uploaded.isError).toBe(false);
  const { id: objectId, versionId } = uploaded.json.object;
  expect([objectId, versionId]).toEqual([files[0].objectId, files[0].versionId]);
  const listed = await mcp.call("list_files", { bucket: "invoices" });
  expect(listed.json.objects).toEqual([{ id: objectId, name: "a.bin", versionId }]);
  const file = { bucket: "invoices", objectId, versionId };
  const downloaded = await mcp.call("download_file", file);
  expect([...Buffer.from(downloaded.json.contentBase64, "base64")]).toEqual([0, 255, 128]);
  const deleted = await mcp.call("delete_file", file);
  expect(deleted.json).toEqual({ success: true });
  expect(files).toEqual([]);
});

test("[493.2] signs each storage request with a 60 second token", async () => {
  const mcp = await connect(service, signedIn("1"));
  await mcp.call("list_files", { bucket: "invoices" });
  await mcp.call("list_files", { bucket: "invoices" });
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    const claims = verified(applicationToken(request));
    // toEqual refuses every other claim.
    expect(claims).toEqual({
      iss: "apso:service:2:staging",
      aud: "apso-storage",
      sub: "user_1",
      serviceId: "2",
      environmentId: "staging",
      tenantId: "default",
      exp: expect.any(Number),
    });
    expect(claims!.exp).toBeGreaterThan(request.at);
    expect(claims!.exp).toBeLessThanOrEqual(request.at + 60);
  }
  expect(applicationToken(requests[0])).not.toBe(applicationToken(requests[1]));
});

test("[493.3] keeps the sign-in token and the signing key in the service", async () => {
  const own = await start(project);
  const headers = signedIn("1", "operator-1");
  const mcp = await connect(own, headers);
  const uploaded = await mcp.call("upload_file", upload(Buffer.from([0, 255, 128])));
  const file = selected(files[0]);
  const results = [
    uploaded,
    await mcp.call("list_files", { bucket: "invoices" }),
    await mcp.call("download_file", file),
    await mcp.call("create_file_link", file),
    await mcp.call("delete_file", file),
  ];
  await own.stop();
  expect(results.map((result) => result.isError)).toEqual([false, false, false, false, false]);
  expect(requests).toHaveLength(5);

  const sent = requests.map((r) => r.url + "\n" + JSON.stringify(r.headers) + "\n" + r.body.toString("latin1"));
  expect(sent.join("\n")).not.toContain(headers.authorization.slice("Bearer ".length));
  expect(requests[3].path).toMatch(/\/links$/);
  expect(requests[3].headers.authorization).toBe("Bearer operator-1");
  expect(sent[3]).not.toContain("ApsoApplication");

  const returned = results.map((result) => result.text).join("\n");
  const everywhere = [...Object.values(projectFiles(project)), own.log(), returned, ...sent].join("\n");
  for (const line of pemBody(storageKeys.privateKey)) expect(everywhere).not.toContain(line);
  const tokens = requests.map((request) => applicationToken(request)).filter(Boolean);
  expect(tokens).toHaveLength(4);
  for (const token of tokens) expect(own.log() + returned).not.toContain(token);
});

test("[493.4] refuses a caller without a verified sign-in token", async () => {
  const mcp = await connect(service, signedIn("1"));
  await mcp.call("list_files", { bucket: "invoices" });
  const application = applicationToken(requests[0]);
  expect(verified(application)).toBeDefined();
  requests = [];

  const status = async (token?: string) => {
    const response = await fetch(service.url + "/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token ? { authorization: "Bearer " + token } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_files", arguments: { bucket: "invoices" } },
      }),
    });
    await response.text();
    return response.status;
  };
  expect(await status()).toBe(401);
  expect(await status(userToken("1", {}, storageKeys.privateKey))).toBe(401);
  expect(await status(application)).toBe(401);
  expect(requests).toEqual([]);
});

test("[493.5] lists no storage tools without a valid storage signing key", async () => {
  const root = createProject({ entities: [item({ mcp: true })] });
  await generate(root);
  const values: [string, string | undefined, string[]][] = [
    ["absent", undefined, []],
    ["text", "private-value", ["private-value"]],
    ...(
      [
        ["RSA private key", rsaKeys.privateKey],
        ["P-384 private key", crypto.generateKeyPairSync("ec", { namedCurve: "P-384" }).privateKey],
        ["P-256 public key", storageKeys.publicKey],
      ] as [string, crypto.KeyObject][]
    ).map(([name, key]): [string, string, string[]] => [name, pem(key), pemBody(key)]),
  ];
  for (const [name, value, secrets] of values) {
    // eslint-disable-next-line no-await-in-loop -- one service at a time
    const keyless = await start(root, { APSO_STORAGE_SIGNING_KEY: value });
    // eslint-disable-next-line no-await-in-loop
    const names = await toolNames(keyless, signedIn("1", "operator-1"));
    // eslint-disable-next-line no-await-in-loop
    await keyless.stop();
    expect([name, names]).toEqual([name, ["create_item", "delete_item", "get_item", "list_items", "update_item"]]);
    expect([name, offLines(keyless)]).toEqual([name, [offLine("APSO_STORAGE_SIGNING_KEY")]]);
    for (const secret of secrets) expect(keyless.log()).not.toContain(secret);
  }
  expect(requests).toEqual([]);
});

test("the signing key is a P-256 private key without a password", () => {
  const { privateKey } = storageKeys;
  const other = (namedCurve: string) => pem(crypto.generateKeyPairSync("ec", { namedCurve }).privateKey);
  const values = {
    accepted: [pem(privateKey), privateKey.export({ type: "sec1", format: "pem" })],
    refused: [
      "",
      privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "secret" }),
      other("secp256k1"),
      pem(crypto.generateKeyPairSync("ed25519").privateKey),
      pem(privateKey).replace(/\n/g, "\\n"),
      "\uDCFF",
    ],
  };
  const script = [
    "import json, sys",
    "from app.autogen.storage import _read_signing_key",
    "values = json.loads(sys.argv[1])",
    "assert [v for v in values['accepted'] if _read_signing_key(v) is None] == []",
    "assert [v for v in [None, *values['refused']] if _read_signing_key(v) is not None] == []",
  ].join("\n");
  const result = spawnSync(python, ["-c", script, JSON.stringify(values)], { cwd: project, encoding: "utf8" });
  expect(result.status === 0 ? "" : result.stderr).toBe("");
});

test("[493.6] returns the storage error when a different key signed the token", async () => {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const untrusted = await start(project, { APSO_STORAGE_SIGNING_KEY: pem(privateKey) });
  const mcp = await connect(untrusted, signedIn("1"));
  const result = await mcp.call("list_files", { bucket: "invoices" });
  expect(result.isError).toBe(true);
  expect(result.text).toContain("HTTP 401");
  expect(requests).toHaveLength(1);
  await untrusted.stop();
});

test("[493.7] names each incorrect storage variable in one log line", async () => {
  const unset = await start(project, { APSO_STORAGE_CONFIG: undefined, APSO_STORAGE_SIGNING_KEY: undefined });
  expect(await toolNames(unset, signedIn("1", "operator-1"))).toEqual([]);
  await unset.stop();
  expect(offLines(unset)).toEqual([offLine("APSO_STORAGE_CONFIG", "APSO_STORAGE_SIGNING_KEY")]);
});

test("a configuration without a declared bucket is named in the log line", async () => {
  const other = await start(project, { APSO_STORAGE_CONFIG: binding({ buckets: { payroll: PAYROLL } }) });
  await other.stop();
  expect(offLines(other)).toEqual([offLine("APSO_STORAGE_CONFIG")]);
});

test("[493.8] uses the file tools with an RS256 sign-in provider", async () => {
  const { jwt, ...auth } = authBlock();
  const root = createProject({ auth: { ...auth, jwt: { issuer: jwt.issuer, jwksUri: jwt.jwksUri } } });
  await generate(root);
  const rs256 = await start(root);
  const mcp = await connect(rs256, { authorization: "Bearer " + userToken("1", {}, rsaKeys.privateKey) });
  expect(await mcp.call("list_files", { bucket: "invoices" })).toMatchObject({ isError: false });
  expect(requests).toHaveLength(1);
  expect(verified(applicationToken(requests[0]))).toMatchObject({ sub: "user_1", tenantId: "default" });
  await rs256.stop();
});

test("removing storage takes /mcp out of a service with no other tool", async () => {
  const root = createProject();
  await generate(root);
  writeSchema(root, { storage: { buckets: [] } });
  await generate(root);
  const written = projectFiles(root);
  expect(written["app/main.py"]).not.toContain("mount_mcp");
  expect(written).not.toHaveProperty(["app/autogen/mcp.py"]);
  expect(written).not.toHaveProperty(["app/autogen/storage.py"]);
});

// ---------- storage policies (apsoai/cli#511) ----------

const FILE_TOOLS: [tool: string, operation: string][] = [
  ["upload_file", "upload"],
  ["list_files", "list"],
  ["download_file", "download"],
  ["delete_file", "remove"],
];
const organizationOf = (user: string) => (user === "user_c" ? "org_2" : "org_1");

/** An MCP client of one signed-in user of features/511.feature. An undefined claim is absent from the token. */
const connectAs = (user: string, claims: Record<string, unknown> = {}) =>
  connect(policyService, {
    // eslint-disable-next-line camelcase -- the claim name of the feature
    authorization: "Bearer " + userToken(undefined, { sub: user, org_id: organizationOf(user), ...claims }),
  });

const put = (bucket: string, name: string, bytes = Buffer.from([1])) => store({ bucket: BUCKET_IDS[bucket], name, bytes });
const pick = (bucket: string, file: StoredFile) => ({ ...selected(file), bucket });
/** Valid arguments of one file tool. */
const validArguments = (tool: string, bucket: string, file: StoredFile): Record<string, unknown> => {
  if (tool === "upload_file") return upload(Buffer.from("x"), { bucket, name: file.name });
  return tool === "list_files" ? { bucket } : pick(bucket, file);
};
const listedNames = (result: ToolResult) => result.json.objects.map((object: { name: string }) => object.name);
const refusedFile = (bucket: string, operation: string) => ({
  isError: true,
  text: "The storage policies of bucket \"" + bucket + "\" do not permit the operation \"" + operation + "\" for this file.",
});
const unnamed = (bucket: string, operation: string) => ({
  isError: true,
  text: "No storage policy of bucket \"" + bucket + "\" permits the operation \"" + operation + "\".",
});

test.each(FILE_TOOLS)("[511.1] refuses %s for a bucket with no policy", async (tool, operation) => {
  const file = put("invoices", "user_a/a.bin");
  const mcp = await connectAs("user_a");
  expect(await mcp.names()).toEqual(STORAGE_TOOLS);
  expect(await mcp.call(tool, validArguments(tool, "invoices", file))).toMatchObject(unnamed("invoices", operation));
  expect(requests).toEqual([]);
});

test("[511.2] permits upload, list, download and remove with a signed-in policy", async () => {
  const first = await connectAs("user_a");
  const second = await connectAs("user_b");
  const uploaded = await first.call("upload_file", upload(Buffer.from([0, 255, 128]), { bucket: "shared" }));
  expect(uploaded.isError).toBe(false);
  expect(listedNames(await second.call("list_files", { bucket: "shared" }))).toEqual(["a.bin"]);
  const downloaded = await second.call("download_file", pick("shared", files[0]));
  expect([...Buffer.from(downloaded.json.contentBase64, "base64")]).toEqual([0, 255, 128]);
  const removed = await second.call("delete_file", pick("shared", files[0]));
  expect(removed.json).toEqual({ success: true });
  expect(files).toEqual([]);
  expect(requests).toHaveLength(4);
});

test.each([
  ["upload_file", "upload"],
  ["delete_file", "remove"],
])("[511.3] refuses %s when no policy of the bucket names the operation", async (tool, operation) => {
  const file = put("readonly", "a.bin");
  const mcp = await connectAs("user_a");
  expect(await mcp.call(tool, validArguments(tool, "readonly", file))).toMatchObject(unnamed("readonly", operation));
  expect(requests).toEqual([]);
  expect(files).toEqual([file]);
});

test("[511.4] permits a user to use its own folder", async () => {
  const mcp = await connectAs("user_a");
  const name = "user_a/2026/a.bin";
  const uploaded = await mcp.call("upload_file", upload(Buffer.from([1, 2]), { bucket: "own", name }));
  expect(uploaded.isError).toBe(false);
  expect(listedNames(await mcp.call("list_files", { bucket: "own" }))).toEqual([name]);
  const downloaded = await mcp.call("download_file", pick("own", files[0]));
  expect([...Buffer.from(downloaded.json.contentBase64, "base64")]).toEqual([1, 2]);
  const removed = await mcp.call("delete_file", pick("own", files[0]));
  expect(removed.json).toEqual({ success: true });
});

test("[511.5] refuses a user for a file in the folder of a different user", async () => {
  const file = put("own", "user_b/b.bin");
  const mcp = await connectAs("user_a");
  const uploaded = await mcp.call("upload_file", upload(Buffer.from("x"), { bucket: "own", name: "user_b/x.bin" }));
  expect(uploaded).toMatchObject(refusedFile("own", "upload"));
  expect(requests).toEqual([]);
  const downloaded = await mcp.call("download_file", pick("own", file));
  expect(downloaded).toMatchObject(refusedFile("own", "download"));
  const removed = await mcp.call("delete_file", pick("own", file));
  expect(removed).toMatchObject(refusedFile("own", "remove"));
  for (const result of [uploaded, downloaded, removed]) expect(result.text).not.toContain("user_b");
  // Only the two metadata requests.
  const objects = SCOPE + "/tenants/default/storage/buckets/" + BUCKET_IDS.own + "/objects/";
  expect(requests.map((r) => r.method + " " + r.url)).toEqual(["GET " + objects + file.objectId, "GET " + objects + file.objectId]);
  expect(files).toEqual([file]);
});

test.each([
  ["user_a/../user_b/x", "name must be"],
  ["user_a/./x", "name must be"],
  ["/x", "name must be"],
  ["user_a", "do not permit the operation"],
  ["user_ab/x", "do not permit the operation"],
  ["USER_A/x", "do not permit the operation"],
  ["x/user_a/y", "do not permit the operation"],
])("[511.6] refuses the file name %s, which is not in the folder of the user", async (name, text) => {
  const mcp = await connectAs("user_a");
  const result = await mcp.call("upload_file", upload(Buffer.from("x"), { bucket: "own", name }));
  expect(result.isError).toBe(true);
  expect(result.text).toContain(text);
  expect(requests).toEqual([]);
});

test("[511.7] limits list_files to the folder of the user", async () => {
  for (const name of ["user_a/a.pdf", "user_a/b.txt", "user_ab/c.pdf", "user_b/user_a/d.pdf"]) put("own", name);
  const mcp = await connectAs("user_a");
  const all = await mcp.call("list_files", { bucket: "own" });
  expect(listedNames(all)).toEqual(["user_a/a.pdf", "user_a/b.txt"]);
  expect(all.json).toMatchObject({ count: 2, hasMore: false, nextCursor: null });
  expect(requests.map((r) => r.query.get("filter"))).toEqual(["user_a/"]);
  expect(listedNames(await mcp.call("list_files", { bucket: "own", filter: ".pdf" }))).toEqual(["user_a/a.pdf"]);
  expect(listedNames(await mcp.call("list_files", { bucket: "own", filter: "user_b/" }))).toEqual([]);
});

test("[511.8] keeps the page cursor when a page has only files of other folders", async () => {
  const pages = [
    { objects: [{ id: "1", name: "user_b/user_a/d.pdf" }], count: 2, hasMore: true, nextCursor: "a+b" },
    { objects: [{ id: "2", name: "user_a/a.pdf" }], count: 2, hasMore: false, nextCursor: null },
  ];
  override = (_request, response) => Boolean(json(response, 200, pages[requests.length - 1]));
  const mcp = await connectAs("user_a");
  const first = await mcp.call("list_files", { bucket: "own", limit: 1 });
  expect(first.json).toEqual({ objects: [], count: 0, hasMore: true, nextCursor: "a+b" });
  const second = await mcp.call("list_files", { bucket: "own", limit: 1, cursor: "a+b" });
  expect(listedNames(second)).toEqual(["user_a/a.pdf"]);
  expect(requests.map((r) => [r.query.get("filter"), r.query.get("cursor")])).toEqual([
    ["user_a/", null],
    ["user_a/", "a+b"],
  ]);
});

test("a list response with an incorrect shape is a storage failure", async () => {
  const mcp = await connectAs("user_a");
  for (const body of [[], {}, { objects: {} }, { objects: [null] }, { objects: [{ name: 7 }] }]) {
    override = (_request, response) => Boolean(json(response, 200, body));
    // eslint-disable-next-line no-await-in-loop -- the stub's answer changes for each call
    const result = await mcp.call("list_files", { bucket: "own" });
    expect([body, result.isError, result.text]).toEqual([body, true, "Storage request failed."]);
  }
});

test("[511.9] shares one folder between two users of one organization", async () => {
  const first = await connectAs("user_a");
  const second = await connectAs("user_b");
  const name = "org_1/plan.pdf";
  const uploaded = await first.call("upload_file", upload(Buffer.from([7]), { bucket: "team", name }));
  expect(uploaded.isError).toBe(false);
  expect(listedNames(await second.call("list_files", { bucket: "team" }))).toEqual([name]);
  const downloaded = await second.call("download_file", pick("team", files[0]));
  expect([...Buffer.from(downloaded.json.contentBase64, "base64")]).toEqual([7]);
});

test("[511.10] refuses a user of a different organization for the shared folder", async () => {
  const file = put("team", "org_1/plan.pdf");
  const mcp = await connectAs("user_c");
  const uploaded = await mcp.call("upload_file", upload(Buffer.from("x"), { bucket: "team", name: "org_1/x.pdf" }));
  expect(uploaded).toMatchObject(refusedFile("team", "upload"));
  expect(await mcp.call("download_file", pick("team", file))).toMatchObject(refusedFile("team", "download"));
  expect(await mcp.call("delete_file", pick("team", file))).toMatchObject(refusedFile("team", "remove"));
  expect(listedNames(await mcp.call("list_files", { bucket: "team" }))).toEqual([]);
  expect(files).toEqual([file]);
});

test.each([
  ["absent", undefined],
  ["null", null],
  ["the number 1", 1],
  ["a list", ["org_1"]],
  ["empty", ""],
  ["one dot", "."],
  ["two dots", ".."],
  ["a path", "org_1/x"],
  ["a backslash path", "org_1\\x"],
])("[511.11] refuses a user whose folder claim is %s", async (_label, value) => {
  const file = put("team", "org_1/plan.pdf");
  // eslint-disable-next-line camelcase -- the claim name of the feature
  const mcp = await connectAs("user_a", { org_id: value });
  for (const [tool, operation] of FILE_TOOLS)
    // eslint-disable-next-line no-await-in-loop -- one call at a time
    expect(await mcp.call(tool, validArguments(tool, "team", file))).toMatchObject({
      isError: true,
      text: "The storage policies of bucket \"team\" do not permit the operation \"" + operation + "\" for this user.",
    });
  expect(requests).toEqual([]);
});

test.each([["org_1"], [undefined], [".."], ["1/storage?x"]])(
  "[511.12] sends each storage request to tenant default when the tenant claim is %s",
  async (orgId) => {
    const mcp = await connectAs("user_a", { orgId });
    const results = [await mcp.call("upload_file", upload(Buffer.from("x"), { bucket: "shared" }))];
    const file = pick("shared", files[0]);
    results.push(
      await mcp.call("list_files", { bucket: "shared" }),
      await mcp.call("download_file", file),
      await mcp.call("delete_file", file)
    );
    expect(results.map((result) => result.isError)).toEqual([false, false, false, false]);
    expect(requests).toHaveLength(4);
    for (const request of requests) {
      expect(request.path).toContain("/tenants/default/storage/buckets/");
      expect(verified(applicationToken(request))).toMatchObject({ tenantId: "default" });
    }
  }
);

test("[511.13] permits a call when one of the policies of the bucket permits it", async () => {
  put("mixed", "user_a/a.pdf");
  put("mixed", "org_1/b.pdf");
  const other = put("mixed", "user_b/c.pdf");
  const mcp = await connectAs("user_a");
  expect(listedNames(await mcp.call("list_files", { bucket: "mixed" }))).toEqual(["user_a/a.pdf", "org_1/b.pdf"]);
  expect(requests.map((r) => r.query.get("filter"))).toEqual(["user_a/", "org_1/"]);
  expect(listedNames(await mcp.call("list_files", { bucket: "mixed", filter: "b.pdf" }))).toEqual(["org_1/b.pdf"]);
  expect(requests.slice(2).map((r) => r.query.get("filter"))).toEqual(["user_a/", "org_1/"]);
  expect(await mcp.call("download_file", pick("mixed", other))).toMatchObject({ isError: false });
  const uploaded = await mcp.call("upload_file", upload(Buffer.from("x"), { bucket: "mixed", name: "org_1/x.pdf" }));
  expect(uploaded).toMatchObject(refusedFile("mixed", "upload"));
});

test.each([
  ["status 404", 404, {}, "Storage returned HTTP 404."],
  ["status 403", 403, {}, "Storage returned HTTP 403."],
  ["the body {}", 200, {}, "Storage request failed."],
  ["the object name 7", 200, { object: { name: 7 } }, "Storage request failed."],
  ["a list", 200, [], "Storage request failed."],
])("[511.14] refuses a download and a removal when the metadata answer is %s", async (_label, status, body, text) => {
  const file = put("own", "user_a/a.bin");
  override = (request, response) =>
    request.path.endsWith("/objects/" + file.objectId) && request.method === "GET" && Boolean(json(response, status, body));
  const mcp = await connectAs("user_a");
  for (const tool of ["download_file", "delete_file"])
    // eslint-disable-next-line no-await-in-loop -- one call at a time
    expect(await mcp.call(tool, pick("own", file))).toMatchObject({ isError: true, text });
  expect(requests.map((r) => [r.method, r.path.endsWith("/objects/" + file.objectId)])).toEqual([
    ["GET", true],
    ["GET", true],
  ]);
  expect(files).toEqual([file]);
});

test("[511.15] keeps create_file_link as an operator tool", async () => {
  const file = put("invoices", "a.bin");
  const user = await connectAs("user_a");
  expect(await user.names()).toEqual(STORAGE_TOOLS);
  const operator = await connect(policyService, signedIn(undefined, "operator-1"));
  const link = await operator.call("create_file_link", pick("invoices", file));
  expect(link.isError).toBe(false);
  expect(link.json).toEqual({ url: expect.any(String), expiresIn: 3600 });
  expect(requests).toHaveLength(1);
  expect(requests[0].path).toContain("/tenants/default/storage/buckets/");
  expect(requests[0].headers.authorization).toBe("Bearer operator-1");
});

test("[511.16] returns 401 for a request with no token", async () => {
  const response = await fetch(policyService.url + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_files", arguments: { bucket: "shared" } },
    }),
  });
  await response.text();
  expect(response.status).toBe(401);
  expect(requests).toEqual([]);
});

test("[511.17] serves no storage tool on the internal MCP address", async () => {
  const root = createProject({ storage: POLICY_STORAGE, entities: [item({ mcp: true })] });
  await generate(root);
  const mixed = await start(root, POLICY_ENV);
  const internal = await connect(mixed, { "x-api-key": API_KEY }, "/mcp/internal");
  expect(await internal.names()).toEqual(["create_item", "delete_item", "get_item", "list_items", "update_item"]);
  expect(await internal.call("list_files", { bucket: "shared" })).toMatchObject({
    isError: true,
    text: "Unknown tool list_files",
  });
  expect(requests).toEqual([]);
  await mixed.stop();
});

/** What a command printed, in one line: oclif breaks a warning into lines that start with a mark. */
const text = (output: string) => output.replace(/[\s›]+/g, " ");

test("[511.18] shows no storage warning for a Python provider with no tenant claim", async () => {
  const warning = "the storage tools need one";
  const auth = { ...authBlock(), claims: undefined };
  const root = createProject({ storage: POLICY_STORAGE, auth });
  const validated = await inProject(root, () => SchemaValidate.run(["--local"]));
  expect(validated.error).toBeUndefined();
  expect(text(validated.output)).not.toContain(warning);
  expect(text(await generate(root))).not.toContain(warning);

  const fields = [{ name: "organizationId", type: "text" }];
  writeSchema(root, { storage: POLICY_STORAGE, auth, entities: [item({ scopeBy: "organizationId", fields })] });
  const scoped = await inProject(root, () => SchemaValidate.run(["--local"]));
  expect(text(scoped.output)).toContain("has no tenant claim, but");
  expect(text(scoped.output)).toContain("is tenant-scoped");
  expect(text(scoped.output)).not.toContain(warning);
});

test.each([
  // eslint-disable-next-line camelcase -- the claim name of the feature
  ["nested", { app_metadata: { org_id: "org_1" } }],
  ["namespaced", { "https://apso.test/org_id": "org_1" }],
])("[511.20] reads the folder claim of bucket %s by its exact name or by its path", async (bucket, claims) => {
  const mcp = await connectAs("user_a", claims);
  const own = await mcp.call("upload_file", upload(Buffer.from("x"), { bucket, name: "org_1/a.bin" }));
  expect(own.isError).toBe(false);
  const other = await mcp.call("upload_file", upload(Buffer.from("x"), { bucket, name: "org_2/a.bin" }));
  expect(other).toMatchObject(refusedFile(bucket, "upload"));
});

test("[511.21] sends no metadata request when a signed-in policy also permits the operation", async () => {
  const file = put("both", "user_b/b.bin");
  const mcp = await connectAs("user_a");
  expect(await mcp.call("download_file", pick("both", file))).toMatchObject({ isError: false });
  expect(requests).toHaveLength(1);
});

test("[511.22] uses only the folder policies whose claim has a valid value", async () => {
  put("mixed", "user_a/a.pdf");
  put("mixed", "org_1/b.pdf");
  // eslint-disable-next-line camelcase -- the claim name of the feature
  const mcp = await connectAs("user_a", { org_id: undefined });
  expect(listedNames(await mcp.call("list_files", { bucket: "mixed" }))).toEqual(["user_a/a.pdf"]);
});

/** Answers a list request with pages, as the platform does: a cursor is valid only with its own filter and limit. */
function pagedList(request: Recorded, response: http.ServerResponse): boolean {
  const { query } = request;
  const [filter, limit] = [query.get("filter") ?? "", Number(query.get("limit"))];
  const bound = JSON.stringify([filter, limit]);
  const [offset, binding] = query.has("cursor") ? JSON.parse(query.get("cursor")!) : [0, bound];
  if (binding !== bound) return Boolean(json(response, 400, { message: "Invalid storage cursor" }));
  const found = files.filter((f) => f.name.includes(filter));
  const hasMore = found.length > offset + limit;
  return Boolean(
    json(response, 200, {
      objects: found.slice(offset, offset + limit).map((f) => ({ id: f.objectId, name: f.name })),
      count: found.length,
      hasMore,
      nextCursor: hasMore ? JSON.stringify([offset + limit, bound]) : null,
    })
  );
}

test("[511.23] tells a user with two folders nothing about the files of other folders", async () => {
  put("mixed", "user_a/org_2/acme-");
  put("mixed", "org_2/acme-1.pdf");
  put("mixed", "org_2/acme-2.pdf");
  override = pagedList;
  const mcp = await connectAs("user_a");
  const answers = [];
  for (const filter of ["org_2/acme-", "org_2/none-"]) {
    // eslint-disable-next-line no-await-in-loop -- the requests stay in sequence
    const { json: page } = await mcp.call("list_files", { bucket: "mixed", limit: 2, filter });
    answers.push([page.count, page.hasMore, page.nextCursor]);
  }
  expect(answers).toEqual([
    [1, false, null],
    [0, false, null],
  ]);
  expect(requests.map((r) => r.query.get("filter"))).toEqual(["user_a/", "org_1/", "user_a/", "org_1/"]);
});

test.each([1, 2, 3, 4, 50])("[511.24] gives each file of two folders one time with limit %d", async (limit) => {
  const own = ["user_a/1", "user_a/2", "user_a/3", "org_1/1", "org_1/2", "org_1/3", "org_1/4"];
  for (const name of [...own, "org_2/1"]) put("mixed", name);
  override = pagedList;
  const mcp = await connectAs("user_a");
  const listed: string[] = [];
  let cursor: string | null | undefined;
  do {
    // eslint-disable-next-line no-await-in-loop -- each page needs the cursor of the page before it
    const page = await mcp.call("list_files", { bucket: "mixed", limit, ...(cursor ? { cursor } : {}) });
    expect(page).toMatchObject({ isError: false });
    expect(page.json.count).toBeLessThanOrEqual(limit);
    expect(page.json.hasMore).toBe(page.json.nextCursor !== null);
    listed.push(...listedNames(page));
    cursor = page.json.nextCursor;
  } while (cursor);
  expect(listed).toEqual(own);
});

test("[511.26] keeps the page size of the caller in each folder", async () => {
  for (let i = 0; i < 49; i++) put("mixed", "user_a/" + i);
  for (let i = 0; i < 200; i++) put("mixed", "org_1/" + i);
  override = pagedList;
  const mcp = await connectAs("user_a");
  const counts: number[] = [];
  let cursor: string | null | undefined;
  do {
    // eslint-disable-next-line no-await-in-loop -- each page needs the cursor of the page before it
    const page = await mcp.call("list_files", { bucket: "mixed", limit: 50, ...(cursor ? { cursor } : {}) });
    counts.push(page.json.count);
    cursor = page.json.nextCursor;
  } while (cursor && counts.length < 10);
  expect(counts).toEqual([49, 50, 50, 50, 50]);
  expect(new Set(requests.map((r) => r.query.get("limit")))).toEqual(new Set(["50"]));
});

test.each(["x", "org_2/", "org_2/abc", "/", "user_a"])(
  "[511.25] refuses the cursor %s, which is not a cursor of the user",
  async (cursor) => {
    const mcp = await connectAs("user_a");
    expect(await mcp.call("list_files", { bucket: "mixed", cursor })).toMatchObject({
      isError: true,
      text: "cursor must be nextCursor of the previous page",
    });
    expect(requests).toEqual([]);
  }
);
