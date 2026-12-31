import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import inquirer from "inquirer";

jest.mock("../../../src/lib/telemetry/telemetry");

import StorageAccess from "../../../src/commands/storage/access";
import StorageCreate from "../../../src/commands/storage/create";
import StorageList from "../../../src/commands/storage/list";

const root = path.resolve(__dirname, "../../..");
const APP = "https://app.apso.cloud";
const SERVER = "https://api.apso.dev";
const BUCKET_PATH =
  "/workspaces/42/services/100/environments/production/tenants/default/storage/buckets";
const APPROVAL_PATH = BUCKET_PATH + "/id-invoices/public-read-approval";
const STORAGE_PATH = /\/storage\/buckets(\/|$)/;

type RawBucket = {
  id: string;
  name: string;
  isPublic: boolean;
  archived_at: string | null; // eslint-disable-line camelcase
};
type Call = {
  origin: string;
  path: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
};
type Result = { error: (Error & { oclif?: { exit?: number } }) | null; stdout: string };

const realFetch = global.fetch;
let savedEnv: NodeJS.ProcessEnv;
let savedExitCode: typeof process.exitCode;
let savedStdinTty: PropertyDescriptor | undefined;
let savedStdoutTty: PropertyDescriptor | undefined;
let dir: string;
let calls: Call[];
// The service id that the platform returns for the linked slug.
let platformServiceId: unknown;
// Answers each request that goes to a storage path.
let storage: (call: Call) => Response;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const bucket = (name: string, isPublic = false, archivedAt: string | null = null): RawBucket => ({
  id: `id-${name}`,
  name,
  isPublic,
  archived_at: archivedAt, // eslint-disable-line camelcase
});

const linkPath = () => path.join(dir, ".apso", "link.json");
const storageCalls = () => calls.filter((c) => STORAGE_PATH.test(c.path));
const posts = () => storageCalls().filter((c) => c.method === "POST");
const patches = () => storageCalls().filter((c) => c.method === "PATCH");

const setTty = (stream: NodeJS.ReadStream | NodeJS.WriteStream, value: boolean) =>
  Object.defineProperty(stream, "isTTY", { value, configurable: true });

const restoreTty = (
  stream: NodeJS.ReadStream | NodeJS.WriteStream,
  descriptor: PropertyDescriptor | undefined
) => {
  if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
  else delete (stream as { isTTY?: boolean }).isTTY;
};

const signIn = (expiresAt = "2099-01-01T00:00:00.000Z") =>
  fs.writeFileSync(
    path.join(dir, "credentials.json"),
    JSON.stringify({
      tokens: { accessToken: "token-1", refreshToken: "refresh-1", expiresAt, tokenType: "Bearer" },
      user: { id: "user-1", email: "user@example.com" },
      updatedAt: "2026-01-01T00:00:00.000Z",
      cliVersion: "0.0.0",
    })
  );

// A platform server that keeps one bucket for each name, as the real one does.
const bucketStore = (...names: string[]) => {
  const stored = new Map(names.map((name) => [name, bucket(name)]));
  return (call: Call): Response => {
    if (call.method === "GET") return json(200, { buckets: [...stored.values()] });
    const { name } = call.body as { name: string };
    if (!stored.has(name)) stored.set(name, bucket(name));
    return json(201, { bucket: stored.get(name) });
  };
};

// A platform server that holds one bucket and changes its access.
const accessStore = (stored: RawBucket) => (call: Call): Response => {
  if (call.method === "GET") return json(200, { buckets: [bucket("reports"), stored] });
  if (call.method === "POST" && call.path.endsWith(`/${stored.id}/public-read-approval`)) {
    stored.isPublic = true;
    return json(200, { bucket: stored });
  }
  if (call.method === "PATCH" && call.path.endsWith(`/${stored.id}`)) {
    stored.isPublic = (call.body as { isPublic: boolean }).isPublic;
    return json(200, { bucket: stored });
  }
  return json(400, { message: "Unexpected access request" });
};

// Lists the private bucket "invoices" and answers each access change with one response.
const answerChange = (answer: () => Response) => (call: Call): Response =>
  call.method === "GET" ? json(200, { buckets: [bucket("invoices")] }) : answer();

type StorageCommand = typeof StorageAccess | typeof StorageCreate | typeof StorageList;

async function run(command: StorageCommand, args: string[]): Promise<Result> {
  const lines: string[] = [];
  const log = jest.spyOn(command.prototype, "log").mockImplementation((line) => {
    lines.push(String(line));
  });
  let error: Result["error"] = null;
  try {
    await command.run(args, root);
  } catch (error_) {
    error = error_ as Error;
  }
  log.mockRestore();
  return { error, stdout: lines.join("\n") };
}

const create = (...args: string[]) => run(StorageCreate, ["invoices", ...args]);
const list = (...args: string[]) => run(StorageList, args);
const access = (...args: string[]) => run(StorageAccess, ["invoices", ...args]);

const mockPrompt = (ok: boolean) =>
  jest.spyOn(inquirer, "prompt").mockImplementation((async () => ({ ok })) as unknown as typeof inquirer.prompt);

const expectLinkRefusal = async () => {
  for (const command of [list, create]) {
    // eslint-disable-next-line no-await-in-loop
    const { error, stdout } = await command();
    expect(error?.oclif?.exit).toBeGreaterThan(0);
    expect(error?.message).toContain("apso link");
    expect(stdout).toBe("");
  }
  expect(storageCalls()).toHaveLength(0);
};

const expectFlagRefusal = async (...flags: string[]) => {
  const { error } = await access(...flags);
  expect(error?.oclif?.exit).toBeGreaterThan(0);
  expect(error?.message).toContain("--public");
  expect(error?.message).toContain("--private");
  expect(storageCalls()).toHaveLength(0);
};

describe("apso storage (#465)", () => {
  beforeEach(() => {
    savedEnv = { ...process.env };
    // oclif sets process.exitCode for each error, which would fail the jest run.
    savedExitCode = process.exitCode;
    for (const key of Object.keys(process.env)) {
      if (key === "CI" || /^APSO_|R2|CLOUDFLARE/.test(key)) delete process.env[key];
    }
    savedStdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    savedStdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    setTty(process.stdin, true);
    setTty(process.stdout, true);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-storage-"));
    process.env.APSO_CONFIG_DIR = dir;
    process.env.APSO_CACHE_DIR = path.join(dir, "cache");
    process.env.APSO_API_URL = APP;
    jest.spyOn(process, "cwd").mockReturnValue(dir);
    signIn();
    fs.mkdirSync(path.join(dir, ".apso"));
    fs.writeFileSync(
      linkPath(),
      JSON.stringify({
        workspaceId: "42",
        workspaceSlug: "my-team",
        // The link can hold an old id; the commands use the id the platform returns.
        serviceId: "99",
        serviceSlug: "my-api",
        linkedAt: "2026-01-01T00:00:00.000Z",
      })
    );

    calls = [];
    platformServiceId = 100;
    storage = bucketStore("invoices");
    global.fetch = jest.fn(async (input: unknown, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const call: Call = {
        origin: url.origin,
        path: url.pathname,
        method: String(init.method),
        headers: { ...(init.headers as Record<string, string>) },
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      };
      calls.push(call);
      if (STORAGE_PATH.test(call.path)) return storage(call);
      if (call.path === "/api/services") {
        return json(200, { data: [{ id: platformServiceId, slug: "my-api", name: "My API" }] });
      }
      if (call.path === "/api/auth/cli/refresh") return json(401, { message: "Unauthorized" });
      return json(500, { message: `Unexpected request: ${call.path}` });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
    process.env = savedEnv;
    process.exitCode = savedExitCode;
    restoreTty(process.stdin, savedStdinTty);
    restoreTty(process.stdout, savedStdoutTty);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("[465.1] creates a private bucket for the linked service", async () => {
    storage = () => json(201, { bucket: bucket("invoices") });

    const { error, stdout } = await create();

    expect(error).toBeNull();
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({ origin: SERVER, path: BUCKET_PATH });
    expect(posts()[0].headers.Authorization).toBe("Bearer token-1");
    expect(posts()[0].body).toEqual({ name: "invoices", isPublic: false });
    expect(stdout).toContain('Bucket "invoices" is ready (private).');

    const explicit = await create("--private");
    expect(explicit.error).toBeNull();
    expect(posts()).toHaveLength(2);
    expect(posts()[1].body).toEqual(posts()[0].body);
  });

  it.each(["", "  "])("[465.1] refuses an empty bucket name %j", async (name) => {
    const { error, stdout } = await run(StorageCreate, [name, "--json"]);
    expect(error?.oclif?.exit).toBeGreaterThan(0);
    expect(stdout).toBe("");
    expect(storageCalls()).toHaveLength(0);
  });

  it("[465.1] refuses malformed create responses", async () => {
    for (const body of [{}, { bucket: { ...bucket("invoices"), archived_at: 123 } }]) { // eslint-disable-line camelcase
      storage = () => json(201, body);
      // eslint-disable-next-line no-await-in-loop
      const { error, stdout } = await create("--json");
      expect(error?.message).toContain("unexpected");
      expect(stdout).toBe("");
    }
  });

  it("[465.2] lists the buckets of the linked service as JSON", async () => {
    storage = () =>
      json(200, { buckets: [bucket("invoices"), bucket("reports", true, "2026-12-01T00:00:00.000Z")] });

    const { error, stdout } = await list("--json");

    expect(error).toBeNull();
    expect(storageCalls()).toHaveLength(1);
    expect(storageCalls()[0]).toMatchObject({ method: "GET", origin: SERVER, path: BUCKET_PATH });
    expect(JSON.parse(stdout)).toEqual({
      service: "my-api",
      environment: "production",
      tenant: "default",
      buckets: [
        { id: "id-invoices", name: "invoices", isPublic: false, archivedAt: null },
        { id: "id-reports", name: "reports", isPublic: true, archivedAt: "2026-12-01T00:00:00.000Z" },
      ],
    });
  });

  it("[465.2] shows the access and the archived state of each bucket as text", async () => {
    storage = () =>
      json(200, { buckets: [bucket("invoices"), bucket("reports", true, "2026-12-01T00:00:00.000Z")] });
    const { stdout } = await list();
    const rows = stdout.split("\n");
    expect(rows.find((row) => row.startsWith("invoices"))).toMatch(/^invoices\s+private$/);
    expect(rows.find((row) => row.startsWith("reports"))).toMatch(/^reports\s+public\s+archived$/);
  });

  it("[465.2] reports an empty list", async () => {
    storage = bucketStore();
    const text = await list();
    const asJson = await list("--json");
    expect(text.stdout).toContain("No buckets.");
    expect(JSON.parse(asJson.stdout).buckets).toEqual([]);
  });

  it("[465.2] refuses a response that is not a bucket list", async () => {
    for (const body of [
      {},
      { buckets: [{ id: "id-1", name: "invoices" }] },
      { buckets: [null] },
      { buckets: [{ ...bucket("invoices"), archived_at: 123 }] }, // eslint-disable-line camelcase
    ]) {
      storage = () => json(200, body);
      // eslint-disable-next-line no-await-in-loop
      const { error, stdout } = await list("--json");
      expect(error?.message).toContain("unexpected");
      expect(stdout).toBe("");
    }
  });

  it("[465.2] emits null when the server omits the archive date", async () => {
    storage = () => json(200, { buckets: [{ id: "id-invoices", name: "invoices", isPublic: false }] });
    const { error, stdout } = await list("--json");
    expect(error).toBeNull();
    expect(JSON.parse(stdout).buckets[0].archivedAt).toBeNull();
  });

  it("[465.3] prints the target service and environment before each result", async () => {
    for (const { error, stdout } of [await list(), await create()]) {
      expect(error).toBeNull();
      const result = stdout.indexOf("invoices");
      expect(result).toBeGreaterThan(-1);
      for (const target of ["my-api", "production"]) {
        expect(stdout.indexOf(target)).toBeGreaterThan(-1);
        expect(stdout.indexOf(target)).toBeLessThan(result);
      }
    }
  });

  it("[465.4] sends the tenant default when the --tenant flag is absent", async () => {
    await list();
    await create();
    expect(storageCalls().map((c) => c.method)).toEqual(["GET", "POST"]);
    for (const call of storageCalls()) expect(call.path).toContain("/tenants/default/storage/buckets");
  });

  it("[465.5] sends the --tenant value in the tenant path segment", async () => {
    const link = fs.readFileSync(linkPath(), "utf8");
    await list("--tenant", "acme");
    await create("--tenant", "acme");
    expect(storageCalls()).toHaveLength(2);
    for (const call of storageCalls()) expect(call.path).toContain("/tenants/acme/storage/buckets");
    expect(fs.readFileSync(linkPath(), "utf8")).toBe(link);

    // A slash stays inside the tenant segment.
    await list("--tenant", "a/../b");
    expect(storageCalls()[2].path).toContain("/tenants/a%2F..%2Fb/storage/buckets");
  });

  it("[465.6] selects the staging environment with the --env flag", async () => {
    const results = [await list("--env", "staging"), await create("--env", "staging")];
    for (const { error, stdout } of results) {
      expect(error).toBeNull();
      expect(stdout).toContain("staging");
    }
    expect(storageCalls()).toHaveLength(2);
    for (const call of storageCalls()) {
      expect(call.path).toContain("/environments/staging/");
      expect(call.origin).toBe(SERVER);
    }
  });

  it("[465.7] repeats a create and keeps one bucket", async () => {
    storage = bucketStore();
    const first = await create("--json");
    const second = await create("--json");
    const listed = await list("--json");
    expect(first.error).toBeNull();
    expect(second.error).toBeNull();
    expect(posts()).toHaveLength(2);
    expect(JSON.parse(first.stdout)).toEqual({
      service: "my-api",
      environment: "production",
      tenant: "default",
      bucket: { id: "id-invoices", name: "invoices", isPublic: false, archivedAt: null },
    });
    expect(JSON.parse(second.stdout).bucket.id).toBe(JSON.parse(first.stdout).bucket.id);
    expect(JSON.parse(listed.stdout).buckets).toHaveLength(1);
  });

  it("[465.8] refuses a create when the login is expired", async () => {
    storage = () => json(401, { message: "Unauthorized" });
    const { error, stdout } = await create();
    expect(error?.message).toContain("apso login");
    expect(stdout).not.toContain("is ready");
    expect(calls.filter((c) => c.path === "/api/auth/cli/refresh")).toMatchObject([
      { origin: APP, method: "POST" },
    ]);
  });

  it("[465.8] sends no request when the stored login is past its local expiry", async () => {
    signIn("2020-01-01T00:00:00.000Z");
    const { error, stdout } = await create();
    expect(error?.message).toContain("apso login");
    expect(stdout).toBe("");
    expect(calls).toHaveLength(0);
  });

  it("[465.8] names the login command when the server refuses a refreshed login", async () => {
    storage = () => json(401, { message: "Unauthorized" });
    const fetchStub = global.fetch;
    global.fetch = jest.fn(async (input: unknown, init: RequestInit = {}) =>
      new URL(String(input)).pathname === "/api/auth/cli/refresh"
        ? json(200, { accessToken: "token-2", expiresIn: 3600 })
        : fetchStub(input as string, init)
    ) as unknown as typeof fetch;
    const { error, stdout } = await create("--json");
    expect(error?.oclif?.exit).toBeGreaterThan(0);
    expect(error?.message).toContain("apso login");
    expect(error?.message).not.toContain("token-");
    expect(stdout).toBe("");
    expect(posts().map((call) => call.headers.Authorization)).toEqual(["Bearer token-1", "Bearer token-2"]);
  });

  it("[465.9] refuses a list for an environment that does not exist", async () => {
    storage = (call) =>
      call.path.includes("/environments/staging/")
        ? json(404, { message: "Not Found" })
        : json(200, { buckets: [] });
    const { error } = await list("--env", "staging");
    expect(error?.oclif?.exit).toBeGreaterThan(0);
    for (const text of ["my-api", "staging", "apso env list", "unavailable or disabled"]) {
      expect(error?.message).toContain(text);
    }
  });

  it("[465.10] refuses a create when the server denies access", async () => {
    storage = () => json(403, { statusCode: 403, message: "Forbidden" });
    const { error, stdout } = await create();
    expect(error?.oclif?.exit).toBeGreaterThan(0);
    expect(error?.message).toContain("Owner or Admin");
    expect(posts()).toHaveLength(1);
    expect(stdout).not.toContain("is ready");
  });

  it("[465.10] shows the server message for a denial that has a code", async () => {
    storage = () => json(403, { code: "SERVICE_SUSPENDED", message: "This service is suspended." });
    const { error, stdout } = await create("--json");
    expect(error?.message).toContain("This service is suspended.");
    expect(error?.message).not.toContain("Owner or Admin");
    expect(stdout).toBe("");
  });

  it("[465.11] refuses a create for a tenant that the server does not accept", async () => {
    storage = (call) =>
      call.path.includes("/tenants/other/")
        ? json(404, { message: "Not Found" })
        : json(201, { bucket: bucket("invoices") });
    const { error } = await create("--tenant", "other");
    expect(error?.oclif?.exit).toBeGreaterThan(0);
    expect(error?.message).toContain("other");
    expect(error?.message).toContain("--tenant");
    expect(storageCalls()).toHaveLength(1);
    expect(storageCalls()[0].path).toContain("/tenants/other/");
  });

  it("[465.12] completes a create with no Cloudflare R2 key in the environment", async () => {
    expect(Object.keys(process.env).filter((key) => /R2|CLOUDFLARE/.test(key))).toEqual([]);
    const isTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    try {
      const { error, stdout } = await create();
      expect(error).toBeNull();
      expect(stdout).toContain("is ready");
      expect(stdout).not.toMatch(/r2|cloudflare/i);
    } finally {
      if (isTTY) Object.defineProperty(process.stdin, "isTTY", isTTY);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  it("[465.13] reports a failure when the bucket exists with public access", async () => {
    storage = () => json(201, { bucket: bucket("invoices", true) });
    for (const args of [[], ["--json"]]) {
      // eslint-disable-next-line no-await-in-loop
      const { error, stdout } = await create(...args);
      expect(error?.oclif?.exit).toBeGreaterThan(0);
      expect(error?.message).toContain("public");
      expect(stdout).not.toContain("invoices");
    }
    expect(storageCalls().map((c) => c.method)).toEqual(["POST", "POST"]);
  });

  it.each([".", "..", "", "  "])(
    "[465.14] refuses the tenant value %j that changes the request path",
    async (tenant) => {
      for (const command of [list, create]) {
        // eslint-disable-next-line no-await-in-loop
        const { error } = await command("--tenant", tenant);
        expect(error?.oclif?.exit).toBeGreaterThan(0);
        expect(error?.message).toContain("--tenant");
      }
      expect(storageCalls()).toHaveLength(0);
    }
  );

  it.each([
    ["https://app.staging.apso.cloud", "", "https://api.staging.apso.dev"],
    ["https://app.apso.cloud/", "", "https://api.apso.dev"],
    ["https://app.apso.cloud", "http://127.0.0.1:4010", "http://127.0.0.1:4010"],
    ["https://app.apso.cloud", " http://localhost:4010/ ", "http://localhost:4010"],
    ["https://app.apso.cloud", "http://[::1]:4010", "http://[::1]:4010"],
    ["https://app.apso.cloud", "https://local.example/", "https://local.example"],
    ["https://app.apso.cloud", "  ", "https://api.apso.dev"],
  ])("[465.15] with API URL %s and APSO_SERVER_URL %j sends the login to %s", async (apiUrl, serverUrl, target) => {
    process.env.APSO_API_URL = apiUrl;
    if (serverUrl) process.env.APSO_SERVER_URL = serverUrl;
    const { error } = await list();
    expect(error).toBeNull();
    expect(storageCalls().map((c) => c.origin)).toEqual([target]);
  });

  it("[465.15] sends the login to no server when the API URL is unknown", async () => {
    process.env.APSO_API_URL = "https://unknown.example";
    const { error } = await list();
    expect(error?.message).toContain("APSO_SERVER_URL");
    expect(storageCalls()).toHaveLength(0);
  });

  it.each([
    "localhost:4010",
    "http://remote.example",
    "https://user:password@local.example",
    "https://local.example/storage",
    "https://local.example?query=1",
    "https://local.example#fragment",
  ])("[465.15] refuses an invalid APSO_SERVER_URL %j", async (serverUrl) => {
    process.env.APSO_SERVER_URL = serverUrl;
    const { error } = await list();
    expect(error?.message).toContain("APSO_SERVER_URL");
    expect(storageCalls()).toHaveLength(0);
  });

  it("[465.15] refreshes on the web app and resends storage with the replacement token", async () => {
    process.env.APSO_API_URL = APP + "/";
    const fetchStub = global.fetch;
    global.fetch = jest.fn(async (input: unknown, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/cli/refresh") {
        calls.push({ origin: url.origin, path: url.pathname, method: String(init.method), headers: {}, body: undefined });
        return json(200, { accessToken: "token-2", expiresIn: 3600 });
      }
      return fetchStub(input as string, init);
    }) as unknown as typeof fetch;
    storage = (call) => call.headers.Authorization === "Bearer token-1"
      ? json(401, { message: "Unauthorized" })
      : json(200, { buckets: [] });

    const { error } = await list();

    expect(error).toBeNull();
    expect(storageCalls().map((call) => [call.origin, call.headers.Authorization])).toEqual([
      [SERVER, "Bearer token-1"],
      [SERVER, "Bearer token-2"],
    ]);
    expect(calls.filter((call) => call.path === "/api/auth/cli/refresh")).toMatchObject([
      { origin: APP, method: "POST" },
    ]);
    expect(calls.find((call) => call.path === "/api/services")?.origin).toBe(APP);
  });

  it("[465.16] uses the linked workspace when APSO_WORKSPACE_ID names a different one", async () => {
    process.env.APSO_WORKSPACE_ID = "77";
    const { error } = await list();
    expect(error).toBeNull();
    expect(storageCalls()).toHaveLength(1);
    expect(storageCalls()[0].path.startsWith("/workspaces/42/")).toBe(true);
    expect(storageCalls()[0].headers["X-Workspace-Id"]).toBe("42");
  });

  it("[465.17] reports a platform server that has no storage routes", async () => {
    storage = (call) => json(404, { message: `Cannot ${call.method} ${call.path}` });
    for (const { error } of [await list(), await create()]) {
      expect(error?.oclif?.exit).toBeGreaterThan(0);
      expect(error?.message).toContain("storage is not available on this platform server");
    }
  });

  it("[465.18] sends a create one time when the server reports a storage failure", async () => {
    storage = () => json(503, { statusCode: 503, message: "Storage unavailable" });
    const text = await create();
    expect(text.error).not.toBeNull();
    expect(text.error?.message).toContain("Storage unavailable");
    expect(text.stdout).not.toContain("is ready");
    expect(posts()).toHaveLength(1);

    const asJson = await create("--json");
    expect(asJson.error?.message).toContain("Storage unavailable");
    expect(asJson.stdout).toBe("");
    expect(posts()).toHaveLength(2);
  });

  it.each(["..", "42/../7", "", "0", "42\n"])(
    "[465.19] refuses the linked workspace id %j that changes the request path",
    async (workspaceId) => {
      fs.writeFileSync(
        linkPath(),
        JSON.stringify({ workspaceId, serviceId: "99", serviceSlug: "my-api", linkedAt: "2026-01-01T00:00:00.000Z" })
      );
      await expectLinkRefusal();
    }
  );

  it.each(["..", "100/../7", ""])(
    "[465.19] refuses the service id %j that changes the request path",
    async (id) => {
      platformServiceId = id;
      await expectLinkRefusal();
    }
  );

  describe("access (#478)", () => {
    let prompt: ReturnType<typeof mockPrompt>;

    beforeEach(() => {
      storage = accessStore(bucket("invoices"));
      prompt = mockPrompt(true);
    });

    it("[478.1] changes a bucket to public access after confirmation", async () => {
      const { error, stdout } = await access("--public");
      expect(error).toBeNull();
      expect(prompt).toHaveBeenCalledTimes(1);
      const [question] = prompt.mock.calls[0][0] as unknown as { message: string; default: boolean }[];
      expect(question.default).toBe(false);
      for (const text of ["bucket setting", "invoices", "my-api", "production", "default", "public read access"]) {
        expect(question.message).toContain(text);
      }
      expect(posts()).toHaveLength(1);
      expect(posts()[0]).toMatchObject({ origin: SERVER, path: APPROVAL_PATH });
      expect(posts()[0].headers.Authorization).toBe("Bearer token-1");
      expect(posts()[0].body).toEqual({});
      expect(patches()).toHaveLength(0);
      for (const text of ["bucket setting", "invoices", "public"]) expect(stdout).toContain(text);
    });

    it("[478.2] changes a bucket to public access with --yes and no prompt", async () => {
      setTty(process.stdin, false);
      const { error } = await access("--public", "--yes");
      expect(error).toBeNull();
      expect(prompt).not.toHaveBeenCalled();
      expect(posts()).toHaveLength(1);
      expect(posts()[0]).toMatchObject({ origin: SERVER, path: APPROVAL_PATH });
    });

    it("[478.3] changes a bucket to private access without confirmation", async () => {
      storage = accessStore(bucket("invoices", true));
      setTty(process.stdin, false);
      const { error, stdout } = await access("--private");
      expect(error).toBeNull();
      expect(prompt).not.toHaveBeenCalled();
      expect(patches()).toHaveLength(1);
      expect(patches()[0]).toMatchObject({ origin: SERVER, path: BUCKET_PATH + "/id-invoices" });
      expect(patches()[0].body).toEqual({ isPublic: false });
      expect(posts()).toHaveLength(0);
      for (const text of ["bucket setting", "invoices", "private"]) expect(stdout).toContain(text);
    });

    it.each([
      [["--public", "--yes"], true],
      [["--private"], false],
    ])("[478.4] prints the bucket setting for %j as JSON", async (flags, isPublic) => {
      const { error, stdout } = await access(...flags, "--json");
      expect(error).toBeNull();
      expect(JSON.parse(stdout)).toEqual({
        service: "my-api",
        environment: "production",
        tenant: "default",
        bucket: { id: "id-invoices", name: "invoices", isPublic, archivedAt: null },
      });
    });

    it("[478.5] selects the environment and the tenant with flags", async () => {
      const { error, stdout } = await access("--public", "--yes", "--env", "staging", "--tenant", "acme");
      expect(error).toBeNull();
      expect(storageCalls().map((c) => c.method)).toEqual(["GET", "POST"]);
      for (const call of storageCalls()) {
        expect(call.path).toContain("/environments/staging/tenants/acme/storage/buckets");
      }
      expect(stdout).toContain("staging");
      expect(stdout).toContain("acme");
    });

    it("[478.6] keeps the bucket setting when the user declines the prompt", async () => {
      prompt = mockPrompt(false);
      const { error, stdout } = await access("--public");
      expect(error).toBeNull();
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(stdout).toContain("Cancelled.");
      expect(posts()).toHaveLength(0);
      expect(patches()).toHaveLength(0);
    });

    const nonInteractive: [string, () => void][] = [
      ["stdin.isTTY=false", () => setTty(process.stdin, false)],
      ["stdout.isTTY=false", () => setTty(process.stdout, false)],
      ["CI=true", () => { process.env.CI = "true"; }],
      ["APSO_NONINTERACTIVE=1", () => { process.env.APSO_NONINTERACTIVE = "1"; }],
    ];
    it.each(nonInteractive)("[478.7] refuses a public access change without --yes when %s", async (_condition, apply) => {
      apply();
      const { error } = await access("--public");
      expect(error?.oclif?.exit).toBe(2);
      expect(error?.message).toContain("Running non-interactively");
      expect(error?.message).toContain("--yes");
      expect(prompt).not.toHaveBeenCalled();
      expect(posts()).toHaveLength(0);
    });

    it("[478.8] refuses an access change when the user is not a workspace Owner or Admin", async () => {
      storage = () => json(403, { statusCode: 403, message: "Forbidden" });
      for (const { error } of [await access("--public", "--yes"), await access("--private")]) {
        expect(error?.oclif?.exit).toBeGreaterThan(0);
        expect(error?.message).toContain("Owner or Admin");
      }
      expect(posts()).toHaveLength(0);
      expect(patches()).toHaveLength(0);
    });

    it("[478.9] reports a failure when the server denies the public approval", async () => {
      storage = answerChange(() => json(403, { statusCode: 403, message: "Forbidden" }));
      const { error, stdout } = await access("--public", "--yes", "--json");
      expect(error?.oclif?.exit).toBeGreaterThan(0);
      expect(error?.message).toContain("Owner or Admin");
      expect(posts().map((c) => c.path)).toEqual([APPROVAL_PATH]);
      expect(stdout).toBe("");
    });

    it("[478.10] refuses a change when the bucket name does not exist", async () => {
      for (const flag of ["--public", "--private"]) {
        // eslint-disable-next-line no-await-in-loop
        const { error } = await run(StorageAccess, ["Invoices", flag]);
        expect(error?.oclif?.exit).toBeGreaterThan(0);
        expect(error?.message).toContain("Invoices");
        expect(error?.message).toContain("apso storage list");
      }
      expect(prompt).not.toHaveBeenCalled();
      expect(posts()).toHaveLength(0);
      expect(patches()).toHaveLength(0);
    });

    it("[478.11] refuses a change when the login is expired", async () => {
      storage = () => json(401, { message: "Unauthorized" });
      for (const { error } of [await access("--public", "--yes"), await access("--private")]) {
        expect(error).not.toBeNull();
        expect(error?.message).toContain("apso login");
      }
      expect(calls.filter((c) => c.path === "/api/auth/cli/refresh").map((c) => c.origin)).toContain(APP);
      expect(posts()).toHaveLength(0);
      expect(patches()).toHaveLength(0);
    });

    it("[478.12] refuses the command when both --public and --private are present", async () => {
      await expectFlagRefusal("--public", "--private", "--yes");
    });

    it("[478.13] refuses the command when --public and --private are both absent", async () => {
      await expectFlagRefusal("--yes");
    });

    it("[478.14] refuses a change when the bucket is archived", async () => {
      storage = accessStore(bucket("invoices", false, "2026-12-01T00:00:00.000Z"));
      for (const { error } of [await access("--public"), await access("--private")]) {
        expect(error?.oclif?.exit).toBeGreaterThan(0);
        expect(error?.message).toContain("invoices");
        expect(error?.message).toContain("archived");
      }
      expect(prompt).not.toHaveBeenCalled();
      expect(posts()).toHaveLength(0);
      expect(patches()).toHaveLength(0);
    });

    it("[478.15] sends a change one time when the server reports a storage failure", async () => {
      storage = answerChange(() => json(503, { statusCode: 503, message: "Storage unavailable" }));
      for (const { error, stdout } of [await access("--public", "--yes"), await access("--private")]) {
        expect(error).not.toBeNull();
        expect(error?.message).toContain("Storage unavailable");
        expect(stdout).not.toContain("bucket setting");
      }
      expect(posts()).toHaveLength(1);
      expect(patches()).toHaveLength(1);
    });

    it.each([
      [["--public", "--yes"], "id-invoices", false],
      [["--public", "--yes"], "id-other", true],
      [["--private"], "id-invoices", true],
      [["--private"], "id-other", false],
    ])("[478.16] reports a failure when %j gets the bucket %s with isPublic %s", async (flags, id, isPublic) => {
      storage = answerChange(() => json(200, { bucket: { ...bucket("invoices", isPublic), id } }));
      const { error, stdout } = await access(...flags, "--json");
      expect(error).not.toBeNull();
      expect(error?.message).toContain("unexpected");
      expect(stdout).toBe("");
      expect(posts().length + patches().length).toBe(1);
    });

    it("[478.17] sends the approval when the bucket already has public access", async () => {
      storage = accessStore(bucket("invoices", true));
      const { error, stdout } = await access("--public", "--yes");
      expect(error).toBeNull();
      expect(posts()).toHaveLength(1);
      expect(posts()[0]).toMatchObject({ origin: SERVER, path: APPROVAL_PATH });
      for (const text of ["bucket setting", "invoices", "public"]) expect(stdout).toContain(text);
    });
  });
});
