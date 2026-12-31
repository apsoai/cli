import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as http from "http";
import type { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";

jest.mock("../../../src/lib/telemetry/telemetry");

import StorageFiles from "../../../src/commands/storage/files";
import StorageUpload from "../../../src/commands/storage/upload";

const root = path.resolve(__dirname, "../../..");
const SERVER = "https://api.apso.dev";
const BUCKETS =
  "/workspaces/42/services/100/environments/production/tenants/default/storage/buckets";
const BUCKET_ID = "11111111-1111-4111-8111-111111111111";
const FILE_ID = "22222222-2222-4222-8222-222222222222";
const VERSION_ID = "33333333-3333-4333-8333-333333333333";
const UPLOAD_PATH = BUCKETS + "/" + BUCKET_ID + "/objects";
const FILE = "january.pdf";
const BYTES = Buffer.from([0x00, 0xff, 0x01, 0x0d, 0x0a]);
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;

type Call = {
  url: URL;
  path: string;
  query: URLSearchParams;
  method: string;
  headers: Record<string, string>;
  init: RequestInit;
};
type Result = { error: (Error & { oclif?: { exit?: number } }) | null; stdout: string };
type Handler = (call: Call) => Response | Promise<Response>;
type Version = { attempt: string; name: string; versionId: string; size: number; mimeType: string };

const realFetch = global.fetch;
let savedEnv: NodeJS.ProcessEnv;
let savedExitCode: typeof process.exitCode;
let dir: string;
let work: string;
let calls: Call[];
let server: http.Server | undefined;
let restoreTty: (() => void)[];
// The versions that the platform server stored. The last one of a name is current.
let versions: Version[];
// The answers of the platform server. Each test replaces the ones it needs.
let buckets: Handler;
let objects: Handler;
let upload: Handler;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refuse = (status: number, message: string, code?: string) => () =>
  json(status, { statusCode: status, message, ...(code ? { code } : {}) });

const object = (name: string, extra: Record<string, unknown> = {}) => ({
  id: FILE_ID,
  name,
  versionId: VERSION_ID,
  size: 5,
  mimeType: "application/pdf",
  modifiedAt: "2026-12-01T00:00:00.000Z",
  versionCount: 1,
  ...extra,
});
const page = (list: unknown[], nextCursor: string | null = null, hasMore = nextCursor !== null) =>
  json(200, { objects: list, count: list.length, hasMore, nextCursor });

// Like the server, returns the same version for an attempt that it knows.
const store = (headers: Record<string, unknown>, name: string) => {
  const attempt = String(headers["x-upload-attempt-id"]);
  let version = versions.find((v) => v.attempt === attempt);
  if (!version) {
    version = {
      attempt,
      name,
      versionId: randomUUID(),
      size: Number(headers["x-file-size"]),
      mimeType: String(headers["x-file-content-type"]),
    };
    versions.push(version);
  }
  const { versionId, size, mimeType } = version;
  return { object: { id: FILE_ID, name, versionId, size, mimeType } };
};
const lowerCase = (headers: Record<string, string>) =>
  Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
const accept: Handler = (call) =>
  json(200, store(lowerCase(call.headers), call.query.get("name") ?? ""));
const disconnect: Handler = () => {
  throw new TypeError("fetch failed");
};

const storageCalls = () => calls.filter((c) => c.path.includes("/storage/buckets"));
const posts = () => calls.filter((c) => c.method === "POST" && c.path.endsWith("/objects"));
const lists = () => calls.filter((c) => c.method === "GET" && c.path.endsWith("/objects"));
const attempts = () => posts().map((c) => c.headers["X-Upload-Attempt-Id"]);
const local = (name: string) => path.join(work, name);
const recordDir = () => path.join(dir, "storage-uploads");

async function run(command: typeof StorageUpload | typeof StorageFiles, args: string[]): Promise<Result> {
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

const send = (...args: string[]) => run(StorageUpload, ["invoices", FILE, ...args]);
const files = (...args: string[]) => run(StorageFiles, ["invoices", ...args]);

const expectSuccess = ({ error }: Result) => expect(error).toBeNull();

const expectFailure = ({ error }: Result, ...texts: string[]) => {
  expect(error).not.toBeNull();
  // oclif exits with 1 for an error that has no exit code.
  expect(error?.oclif?.exit ?? 1).toBeGreaterThan(0);
  for (const text of texts) expect(error?.message).toContain(text);
};

type Received = { headers: http.IncomingHttpHeaders; name: string; bytes: Buffer };

// Sends the uploads to a local HTTP server, so the bytes and a lost connection are real.
async function serve(
  handler: (received: Received, req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<Received[]> {
  const received: Received[] = [];
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const name = new URL(String(req.url), SERVER).searchParams.get("name") ?? "";
      const item = { headers: req.headers, name, bytes: Buffer.concat(chunks) };
      received.push(item);
      handler(item, req, res);
    });
  });
  await new Promise<void>((resolve) => {
    server!.listen(0, "127.0.0.1", resolve);
  });
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  upload = (call) => realFetch(origin + call.path + call.url.search, call.init);
  return received;
}

const respond = (res: http.ServerResponse, body: unknown) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const writeCredentials = () =>
  fs.writeFileSync(
    path.join(dir, "credentials.json"),
    JSON.stringify({
      tokens: {
        accessToken: "token-1",
        refreshToken: "refresh-1",
        expiresAt: "2099-01-01T00:00:00.000Z",
        tokenType: "Bearer",
      },
      user: { id: "user-1", email: "user@example.com" },
      updatedAt: "2026-01-01T00:00:00.000Z",
      cliVersion: "0.0.0",
    })
  );

const setTerminal = (isTTY: boolean) => {
  for (const stream of [process.stdin, process.stdout]) {
    const saved = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { value: isTTY, configurable: true });
    restoreTty.push(() => {
      if (saved) Object.defineProperty(stream, "isTTY", saved);
      else delete (stream as { isTTY?: boolean }).isTTY;
    });
  }
};

describe("apso storage upload and files (#466)", () => {
  beforeEach(() => {
    savedEnv = { ...process.env };
    // oclif sets process.exitCode for each error, which would fail the jest run.
    savedExitCode = process.exitCode;
    for (const key of Object.keys(process.env)) {
      if (/^APSO_|^CI$|R2|CLOUDFLARE/.test(key)) delete process.env[key];
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-upload-"));
    work = path.join(dir, "work");
    fs.mkdirSync(path.join(work, ".apso"), { recursive: true });
    fs.writeFileSync(local(FILE), BYTES);
    process.env.APSO_CONFIG_DIR = dir;
    process.env.APSO_CACHE_DIR = path.join(dir, "cache");
    process.env.APSO_API_URL = "https://app.apso.cloud";
    jest.spyOn(process, "cwd").mockReturnValue(work);
    writeCredentials();
    fs.writeFileSync(
      path.join(work, ".apso", "link.json"),
      JSON.stringify({
        workspaceId: "42",
        workspaceSlug: "my-team",
        serviceId: "100",
        serviceSlug: "my-api",
        linkedAt: "2026-01-01T00:00:00.000Z",
      })
    );
    restoreTty = [];
    setTerminal(false);

    calls = [];
    versions = [];
    buckets = () => json(200, { buckets: [{ id: BUCKET_ID, name: "invoices", isPublic: false }] });
    objects = (call) => {
      const current = new Map(versions.map((v) => [v.name, object(v.name, v)]));
      return page([...current.values()].filter((o) => o.name.includes(call.query.get("filter") ?? "")));
    };
    upload = accept;
    global.fetch = jest.fn(async (input: unknown, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const call: Call = {
        url,
        path: url.pathname,
        query: url.searchParams,
        method: init.method ?? "GET",
        headers: { ...(init.headers as Record<string, string>) },
        init,
      };
      calls.push(call);
      if (call.path.endsWith("/objects")) return call.method === "POST" ? upload(call) : objects(call);
      if (call.path.endsWith("/storage/buckets")) return buckets(call);
      if (call.path === "/api/services") {
        return json(200, { data: [{ id: 100, slug: "my-api", name: "My API" }] });
      }
      if (call.path === "/api/auth/cli/refresh") return json(401, { message: "Expired" });
      return json(400, { message: "Unexpected request: " + call.path });
    }) as unknown as typeof fetch;
  });

  afterEach(async () => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
    for (const restore of restoreTty.reverse()) restore();
    process.env = savedEnv;
    process.exitCode = savedExitCode;
    if (server) {
      const closing = server;
      server = undefined;
      closing.closeAllConnections();
      await new Promise((resolve) => {
        closing.close(resolve);
      });
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("[466.1] uploads a local file to a bucket", async () => {
    fs.mkdirSync(local("reports"));
    fs.writeFileSync(local("reports/january.pdf"), BYTES);
    const received = await serve((item, _req, res) => respond(res, store(item.headers, item.name)));

    const { error, stdout } = await run(StorageUpload, ["invoices", "reports/january.pdf"]);

    expect(error).toBeNull();
    expect(posts()).toHaveLength(1);
    expect(posts()[0].url.origin).toBe(SERVER);
    expect(posts()[0].path).toBe(UPLOAD_PATH);
    expect(Object.fromEntries(posts()[0].query)).toEqual({ name: "january.pdf" });
    expect(received).toHaveLength(1);
    expect(received[0].bytes.equals(BYTES)).toBe(true);
    expect(received[0].headers).toMatchObject({
      authorization: "Bearer token-1",
      "x-workspace-id": "42",
      "content-type": "application/octet-stream",
      "content-length": "5",
      "x-file-content-type": "application/pdf",
      "x-file-size": "5",
      "x-upload-attempt-id": expect.stringMatching(UUID),
    });
    expect(stdout).toContain('Uploaded "january.pdf" to bucket "invoices" (5 bytes)');
  });

  it("[466.2] lists the files of a bucket as JSON", async () => {
    objects = () =>
      page([
        object("2026/january.pdf"),
        object("2026/february.pdf", { size: null, mimeType: null, modifiedAt: null, versionId: null }),
      ]);
    const { error, stdout } = await files("--json");

    expect(error).toBeNull();
    expect(JSON.parse(stdout)).toEqual({
      service: "my-api",
      environment: "production",
      tenant: "default",
      bucket: "invoices",
      files: [
        {
          name: "2026/january.pdf",
          size: 5,
          mimeType: "application/pdf",
          modifiedAt: "2026-12-01T00:00:00.000Z",
          versionId: VERSION_ID,
        },
        { name: "2026/february.pdf", size: null, mimeType: null, modifiedAt: null, versionId: null },
      ],
    });
  });

  it("[466.2] refuses a file row that has an incorrect value", async () => {
    for (const extra of [{ name: 5 }, { size: -1 }, { size: "5" }, { mimeType: 5 }, { modifiedAt: 5 }, { versionId: 5 }]) {
      objects = () => page([object("a.pdf", extra)]);
      // eslint-disable-next-line no-await-in-loop
      expectFailure(await files(), "unexpected storage response");
    }
  });

  it("[466.3] lists the files from all result pages", async () => {
    objects = (call) =>
      call.query.get("cursor") === "page-2"
        ? page([object("b.pdf", { size: null, modifiedAt: null })])
        : page([object("a.pdf")], "page-2");

    const { error, stdout } = await files();

    expect(error).toBeNull();
    expect(stdout).toMatch(/^a\.pdf +5 +2026-12-01T00:00:00\.000Z$/m);
    expect(stdout).toMatch(/^b\.pdf +- +-$/m);
    expect(lists().map((c) => Object.fromEntries(c.query))).toEqual([
      { limit: "1000" },
      { limit: "1000", cursor: "page-2" },
    ]);
  });

  it("[466.4] prints the upload result as JSON", async () => {
    const { error, stdout } = await send("--json");
    expect(error).toBeNull();
    expect(JSON.parse(stdout)).toEqual({
      service: "my-api",
      environment: "production",
      tenant: "default",
      bucket: "invoices",
      file: "january.pdf",
      bytes: 5,
      versionId: versions[0].versionId,
    });
  });

  it("[466.5] prints the target service and environment before each result", async () => {
    for (const { error, stdout } of [await send(), await files()]) {
      expect(error).toBeNull();
      const result = stdout.indexOf("january.pdf");
      for (const target of ["my-api", "production"]) {
        expect(stdout.indexOf(target)).toBeGreaterThan(-1);
        expect(stdout.indexOf(target)).toBeLessThan(result);
      }
    }
  });

  it("[466.6] selects the environment and the tenant with flags", async () => {
    const flags = ["--env", "staging", "--tenant", "acme"];
    for (const { error, stdout } of [await send(...flags), await files(...flags)]) {
      expect(error).toBeNull();
      expect(stdout).toContain("staging");
      expect(stdout).toContain("acme");
    }
    expect(storageCalls()).toHaveLength(4);
    for (const call of storageCalls()) {
      expect(call.path).toContain("/environments/staging/tenants/acme/storage/buckets");
    }
  });

  it.each(["missing.pdf", "reports"])("[466.7] refuses the local path %s that is not a file", async (name) => {
    fs.mkdirSync(local("reports"));
    expectFailure(await run(StorageUpload, ["invoices", name]), name);
    expect(storageCalls()).toHaveLength(0);
  });

  it("[466.7] reports a file that is too large to read and permits a symbolic link", async () => {
    fs.symlinkSync(local(FILE), local("link.pdf"));
    expectSuccess(await run(StorageUpload, ["invoices", "link.pdf"]));
    expect(posts()).toHaveLength(1);

    fs.truncateSync(local(FILE), 3 * 1024 ** 3);
    expectFailure(await send(), "january.pdf", "ERR_FS_FILE_TOO_LARGE");
    expect(posts()).toHaveLength(1);
  });

  it("[466.8] reports a quota error from the server and exits nonzero", async () => {
    upload = refuse(409, "Storage capacity exceeded", "STORAGE_CAPACITY_EXCEEDED");
    const result = await send("--json");
    expectFailure(result, "Storage capacity exceeded");
    expect(posts()).toHaveLength(1);
    expect(result.stdout).toBe("");
  });

  it("[466.9] reports an interrupted upload and exits nonzero", async () => {
    await serve((_item, req) => req.socket.destroy());
    const result = await send();
    expectFailure(result, "did not complete", "Run the same command again");
    expect(posts()).toHaveLength(1);
    expect(result.stdout).not.toContain("Uploaded");
  });

  it("[466.9] reports an upload that times out", async () => {
    upload = () => {
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    };
    expectFailure(await send(), "did not complete", "Run the same command again");
    expect(posts()).toHaveLength(1);
  });

  it("[466.9] does not call a failure before the POST an incomplete upload", async () => {
    buckets = refuse(400, "Bad bucket request");
    const result = await send();
    expectFailure(result, "Bad bucket request");
    expect(result.error?.message).not.toContain("did not complete");
    expect(posts()).toHaveLength(0);
  });

  it("[466.10] repeats an interrupted upload and keeps one version", async () => {
    let lost = true;
    await serve((item, req, res) => {
      const body = store(item.headers, item.name);
      if (lost) req.socket.destroy();
      else respond(res, body);
      lost = false;
    });
    expectFailure(await send());
    expectSuccess(await send());
    expect(attempts()).toHaveLength(2);
    expect(attempts()[1]).toBe(attempts()[0]);
    expect(versions.filter((v) => v.name === FILE)).toHaveLength(1);
    expect(fs.readdirSync(recordDir())).toEqual([]);
  });

  it("[466.10] keeps only the attempt identifier, and only for the user", async () => {
    upload = disconnect;
    expectFailure(await send());
    const [record, ...others] = fs.readdirSync(recordDir());
    expect(others).toEqual([]);
    expect(record).toMatch(/^[\da-f]{64}$/);
    const recordPath = path.join(recordDir(), record);
    expect(fs.readFileSync(recordPath, "utf8")).toBe(attempts()[0]);
    expect(fs.statSync(recordPath).mode % 0o1000).toBe(0o600);

    // A damaged record cannot identify an attempt, so the CLI replaces it.
    fs.writeFileSync(recordPath, "damaged");
    expectFailure(await send());
    expect(attempts()[1]).toMatch(UUID);
    expect(fs.readFileSync(recordPath, "utf8")).toBe(attempts()[1]);
  });

  it("[466.10] uses one identifier for two uploads at the same time", async () => {
    upload = disconnect;
    const log = jest.spyOn(StorageUpload.prototype, "log").mockImplementation(() => {
      // The output is not a part of this test.
    });
    const results = await Promise.allSettled([1, 2].map(() => StorageUpload.run(["invoices", FILE], root)));
    log.mockRestore();
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(attempts()).toHaveLength(2);
    expect(attempts()[1]).toBe(attempts()[0]);
  });

  it("[466.11] uses a new attempt for changed bytes and after a completed upload", async () => {
    upload = disconnect;
    expectFailure(await send());
    upload = accept;
    fs.writeFileSync(local(FILE), "other");
    expectSuccess(await send());
    expectSuccess(await send());
    expect(attempts()).toHaveLength(3);
    expect(new Set(attempts()).size).toBe(3);
  });

  it("[466.12] uses a new attempt when the server released the earlier attempt", async () => {
    upload = disconnect;
    expectFailure(await send());
    const [earlier] = attempts();
    calls = [];
    upload = (call) =>
      call.headers["X-Upload-Attempt-Id"] === earlier
        ? refuse(409, "Use a new upload attempt identifier", "STORAGE_UPLOAD_ATTEMPT_RELEASED")()
        : accept(call);

    expectSuccess(await send());
    expect(attempts()).toHaveLength(2);
    expect(attempts()[0]).toBe(earlier);
    expect(attempts()[1]).toMatch(UUID);
    expect(attempts()[1]).not.toBe(earlier);
    // The new identifier has no earlier result to compare.
    expect(lists()).toHaveLength(0);
  });

  it("[466.12] keeps the new attempt when the second POST also fails", async () => {
    upload = (call) =>
      posts().length === 1
        ? refuse(409, "Use a new upload attempt identifier", "STORAGE_UPLOAD_ATTEMPT_RELEASED")()
        : disconnect(call);
    expectFailure(await send(), "did not complete");
    expect(attempts()).toHaveLength(2);
    upload = accept;
    expectSuccess(await send());
    expect(attempts()[2]).toBe(attempts()[1]);
  });

  it("[466.13] reports a repeated upload that is not the current version", async () => {
    upload = async (call) => {
      await accept(call);
      return disconnect(call);
    };
    expectFailure(await send());
    versions.push({ ...versions[0], attempt: randomUUID(), versionId: randomUUID() });
    upload = accept;

    const result = await send();
    expectFailure(result, "newer version");
    expect(result.stdout).not.toContain("Uploaded");
    expectSuccess(await send());
    expect(attempts()[1]).toBe(attempts()[0]);
    expect(attempts()[2]).toMatch(UUID);
    expect(attempts()[2]).not.toBe(attempts()[0]);
  });

  it("[466.14] refuses a bucket that is not in the selected environment", async () => {
    const production = buckets;
    buckets = (call) =>
      call.path.includes("/environments/staging/") ? json(200, { buckets: [] }) : production(call);
    for (const result of [await send("--env", "staging"), await files("--env", "staging")]) {
      expectFailure(result, "invoices", "apso storage list");
    }
    expect(posts()).toHaveLength(0);
  });

  it.each([
    ["GET", 0],
    ["POST", 1],
  ])("[466.15] refuses an upload when the server denies a %s request", async (method, count) => {
    if (method === "GET") buckets = refuse(403, "Forbidden");
    else upload = refuse(403, "Forbidden");
    const result = await send();
    expectFailure(result, "Owner or Admin");
    expect(posts()).toHaveLength(count);
    expect(result.stdout).not.toContain("Uploaded");
  });

  it("[466.16] refuses a file list when the server denies access", async () => {
    buckets = refuse(403, "Forbidden");
    objects = refuse(403, "Forbidden");
    const result = await files("--json");
    expectFailure(result, "Owner or Admin");
    expect(result.stdout).toBe("");
  });

  it("[466.17] refuses an upload and a file list when the login is expired", async () => {
    buckets = refuse(401, "Unauthorized");
    objects = refuse(401, "Unauthorized");
    upload = refuse(401, "Unauthorized");
    for (const command of [send, files]) {
      writeCredentials();
      // eslint-disable-next-line no-await-in-loop
      expectFailure(await command(), "apso login");
    }
    expect(calls.filter((c) => c.url.href === "https://app.apso.cloud/api/auth/cli/refresh")).toHaveLength(2);
    expect(posts()).toHaveLength(0);
  });

  it.each([
    [409, "Upload already active"],
    [413, "File too large"],
    [415, "Content type denied"],
    [503, "Storage upload unavailable"],
  ])("[466.18] reports an upload that the server refuses with %i", async (status, message) => {
    upload = refuse(status, message);
    expectFailure(await send(), message);
    expect(posts()).toHaveLength(1);
  });

  it("[466.19] reports a failure when the response does not confirm the upload", async () => {
    upload = () => json(200, {});
    const result = await send("--json");
    expectFailure(result, "unexpected");
    expect(result.stdout).toBe("");

    for (const extra of [{ id: ".." }, { versionId: null }, { name: "other.pdf" }, { size: 4 }, { size: null }]) {
      upload = () => json(200, { object: object(FILE, extra) });
      // eslint-disable-next-line no-await-in-loop
      expectFailure(await send(), "unexpected");
    }
  });

  it("[466.20] prints no partial list when a later page fails", async () => {
    objects = (call) =>
      call.query.get("cursor") === "page-2"
        ? refuse(400, "Bad cursor")()
        : page([object("a.pdf")], "page-2");
    const result = await files("--json");
    expectFailure(result, "Bad cursor");
    expect(result.stdout).toBe("");
    const text = await files();
    expect(text.stdout).not.toContain("a.pdf");
  });

  it("[466.21] lists a bucket that has no files", async () => {
    const text = await files();
    expectSuccess(text);
    expect(text.stdout).toContain("No files.");
    const result = await files("--json");
    expectSuccess(result);
    expect(JSON.parse(result.stdout).files).toEqual([]);
  });

  it("[466.22] uploads an empty file", async () => {
    fs.writeFileSync(local("empty.bin"), "");
    const received = await serve((item, _req, res) => respond(res, store(item.headers, item.name)));
    const result = await run(StorageUpload, ["invoices", "empty.bin"]);
    expectSuccess(result);
    expect(received[0].bytes).toHaveLength(0);
    expect(received[0].headers).toMatchObject({
      "x-file-size": "0",
      "x-file-content-type": "application/octet-stream",
    });
    expect(result.stdout).toContain("0 bytes");
  });

  it("[466.22] uses the general type for a name that has no extension", async () => {
    fs.writeFileSync(local("pdf"), BYTES);
    expectSuccess(await run(StorageUpload, ["invoices", "pdf"]));
    expect(posts()[0].headers["X-File-Content-Type"]).toBe("application/octet-stream");
  });

  it.each(["a%20b.pdf", "a\\b.pdf", "a\u0001b.pdf", "a\u0085b.pdf"])(
    "[466.23] refuses the local file name %j that the server would change",
    async (name) => {
      fs.writeFileSync(local(name), BYTES);
      const result = await run(StorageUpload, ["invoices", name]);
      expectFailure(result, name === "a%20b.pdf" ? name : "file name");
      expect(storageCalls()).toHaveLength(0);
    }
  );

  it("[466.24] completes an upload with no Cloudflare R2 key in the environment", async () => {
    expect(Object.keys(process.env).filter((key) => /R2|CLOUDFLARE/.test(key))).toEqual([]);
    const { error, stdout } = await send();
    expect(error).toBeNull();
    expect(stdout).not.toMatch(/r2|cloudflare/i);
  });

  it("[466.25] tells the user to wait when an earlier upload is active", async () => {
    upload = refuse(409, "Upload already active");
    for (const result of [await send(), await send()]) expectFailure(result, "30 seconds");
    expect(attempts()).toHaveLength(2);
    expect(attempts()[1]).toBe(attempts()[0]);
  });

  it("[466.26] sends no file when the CLI cannot keep the attempt", async () => {
    fs.writeFileSync(recordDir(), "");
    expectFailure(await send(), "upload attempt");
    expect(posts()).toHaveLength(0);
  });

  it.each(["Retry binding conflicts", "Retry content conflicts"])(
    "[466.27] discards an attempt that the server refuses with %s",
    async (message) => {
      upload = refuse(409, message);
      expectFailure(await send(), message);
      upload = accept;
      expectSuccess(await send());
      expect(attempts()).toHaveLength(2);
      expect(attempts()[1]).not.toBe(attempts()[0]);
    }
  );

  it.each([[null], ["same-1"]])(
    "[466.28] stops when each object list page has the cursor %j",
    async (cursor) => {
      objects = () => page([object("a.pdf")], cursor, true);
      const result = await files("--json");
      expectFailure(result, "unexpected");
      expect(result.stdout).toBe("");
      expect(lists()).toHaveLength(cursor === null ? 1 : 2);
    }
  );
});
