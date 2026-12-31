import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import * as fs from "fs";
import * as http from "http";
import inquirer from "inquirer";
import type { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";

jest.mock("../../../src/lib/telemetry/telemetry");

import StorageDownload from "../../../src/commands/storage/download";
import StorageLink from "../../../src/commands/storage/link";

const root = path.resolve(__dirname, "../../..");
const SERVER = "https://api.apso.dev";
const BUCKETS =
  "/workspaces/42/services/100/environments/production/tenants/default/storage/buckets";
const BUCKET_ID = "11111111-1111-4111-8111-111111111111";
const FILE_ID = "22222222-2222-4222-8222-222222222222";
const VERSION_ID = "33333333-3333-4333-8333-333333333333";
const OTHER_ID = "44444444-4444-4444-8444-444444444444";
const FILE = "2026/january.pdf";
const BYTES = Buffer.from([0x00, 0xff, 0x01, 0x0d, 0x0a]);
const LINK = SERVER + "/storage/links/secret-token";
const LINKS_PATH = `${BUCKETS}/${BUCKET_ID}/objects/${FILE_ID}/links`;
const PROVIDER_URL = "https://account.r2.cloudflarestorage.com/key";

type Call = {
  url: string;
  origin: string;
  path: string;
  query: URLSearchParams;
  method: string;
  headers: Record<string, string>;
  body: any;
  init: RequestInit;
};
type Result = { error: (Error & { oclif?: { exit?: number } }) | null; stdout: string };
type Handler = (call: Call) => Response | Promise<Response>;

const realFetch = global.fetch;
const realSetTimeout = setTimeout;
let savedEnv: NodeJS.ProcessEnv;
let savedExitCode: typeof process.exitCode;
let dir: string;
let work: string;
let calls: Call[];
let server: http.Server | undefined;
let restoreTty: (() => void)[];
// The answers of the platform server. Each test replaces the ones it needs.
let buckets: Handler;
let objects: Handler;
let links: Handler;
let download: Handler;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const object = (name: string, extra: Record<string, unknown> = {}) => ({
  id: FILE_ID,
  name,
  versionId: VERSION_ID,
  size: 5,
  ...extra,
});
const page = (list: unknown[], nextCursor: string | null = null) =>
  json(200, { objects: list, count: list.length, hasMore: nextCursor !== null, nextCursor });

const forbidden = () => json(403, { statusCode: 403, message: "Forbidden" });

// An archived bucket does not count as a bucket with the name.
const archived = () =>
  json(200, {
    // eslint-disable-next-line camelcase
    buckets: [{ id: BUCKET_ID, name: "reports", isPublic: false, archived_at: "2026-12-01T00:00:00.000Z" }],
  });

const storageCalls = () => calls.filter((c) => c.path.includes("/storage/buckets"));
const posts = () => calls.filter((c) => c.method === "POST");
const downloads = () => calls.filter((c) => c.path.startsWith("/storage/links/"));
const localFiles = () => fs.readdirSync(work).filter((name) => name !== ".apso");
const local = (name: string) => path.join(work, name);

async function run(command: typeof StorageDownload | typeof StorageLink, args: string[]): Promise<Result> {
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

const get = (...args: string[]) => run(StorageDownload, ["invoices", FILE, ...args]);
const link = (...args: string[]) => run(StorageLink, ["invoices", FILE, ...args]);

const expectSuccess = ({ error }: Result) => expect(error).toBeNull();

const expectFailure = ({ error }: Result, ...texts: string[]) => {
  expect(error).not.toBeNull();
  // oclif exits with 1 for an error that has no exit code.
  expect(error?.oclif?.exit ?? 1).toBeGreaterThan(0);
  for (const text of texts) expect(error?.message).toContain(text);
};

// Sends the link request to a local HTTP server, so a connection failure is a real one.
async function serve(handler: http.RequestListener): Promise<string> {
  server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server!.listen(0, "127.0.0.1", resolve);
  });
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  download = (call) => realFetch(origin + call.path, call.init);
  return origin;
}

const sendTwoBytes = (res: http.ServerResponse, then?: () => void) => {
  res.writeHead(200, { "content-length": "5" });
  res.write(BYTES.subarray(0, 2));
  if (then) realSetTimeout(then, 50);
};

// Waits until the command has written the first bytes to its temporary file.
async function partialFile(): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (localFiles().some((name) => fs.statSync(local(name)).size === 2)) return;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      realSetTimeout(resolve, 10);
    });
  }
  throw new Error("The command wrote no partial file.");
}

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

describe("apso storage download and link (#467)", () => {
  beforeEach(() => {
    savedEnv = { ...process.env };
    // oclif sets process.exitCode for each error, which would fail the jest run.
    savedExitCode = process.exitCode;
    for (const key of Object.keys(process.env)) {
      if (/^APSO_|^CI$|R2|CLOUDFLARE/.test(key)) delete process.env[key];
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-files-"));
    work = path.join(dir, "work");
    fs.mkdirSync(path.join(work, ".apso"), { recursive: true });
    process.env.APSO_CONFIG_DIR = dir;
    process.env.APSO_CACHE_DIR = path.join(dir, "cache");
    process.env.APSO_API_URL = "https://app.apso.cloud";
    jest.spyOn(process, "cwd").mockReturnValue(work);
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
    buckets = () => json(200, { buckets: [{ id: BUCKET_ID, name: "invoices", isPublic: false }] });
    objects = (call) => {
      const stored = [object(FILE)];
      return page(stored.filter((o) => o.name.includes(call.query.get("filter") ?? "")));
    };
    links = (call) => json(201, { url: LINK, expiresIn: call.body.expiresIn });
    download = () => new Response(BYTES);
    global.fetch = jest.fn(async (input: unknown, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const call: Call = {
        url: url.href,
        origin: url.origin,
        path: url.pathname,
        query: url.searchParams,
        method: init.method ?? "GET",
        headers: { ...(init.headers as Record<string, string>) },
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        init,
      };
      calls.push(call);
      if (call.path.startsWith("/storage/links/")) return download(call);
      if (call.path.endsWith("/links")) return links(call);
      if (call.path.endsWith("/objects")) return objects(call);
      if (call.path.endsWith("/storage/buckets")) return buckets(call);
      if (call.path === "/api/services") {
        return json(200, { data: [{ id: 100, slug: "my-api", name: "My API" }] });
      }
      return json(400, { message: "Unexpected request: " + call.path });
    }) as unknown as typeof fetch;
  });

  afterEach(async () => {
    jest.useRealTimers();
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

  it("[467.1] downloads a file and gets the same bytes", async () => {
    const { error, stdout } = await get();

    expect(error).toBeNull();
    expect(localFiles()).toEqual(["january.pdf"]);
    expect(fs.readFileSync(local("january.pdf")).equals(BYTES)).toBe(true);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({ origin: SERVER, path: LINKS_PATH });
    expect(posts()[0].body).toEqual({ version: VERSION_ID, expiresIn: 60 });
    expect(stdout).toContain("january.pdf");
    expect(stdout).toContain("5 bytes");
  });

  it("[467.1] accepts a file of 0 bytes", async () => {
    objects = () => page([object(FILE, { size: 0 })]);
    await serve((_req, res) => {
      res.end();
    });
    const { error, stdout } = await get();
    expect(error).toBeNull();
    expect(fs.statSync(local("january.pdf")).size).toBe(0);
    expect(stdout).toContain("0 bytes");
  });

  it("[467.2] creates a one-hour link for a file", async () => {
    const { error, stdout } = await link("--expires", "1h");

    expect(error).toBeNull();
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({ origin: SERVER, path: LINKS_PATH });
    expect(posts()[0].body).toEqual({ version: VERSION_ID, expiresIn: 3600 });
    expect(stdout).toContain(LINK);
    expect(stdout).toContain("1h");
  });

  it("[467.3] prints the link result as JSON for the staging environment", async () => {
    const { error, stdout } = await link("--expires", "1h", "--env", "staging", "--json");

    expect(error).toBeNull();
    expect(JSON.parse(stdout)).toEqual({
      service: "my-api",
      environment: "staging",
      tenant: "default",
      bucket: "invoices",
      file: FILE,
      expiresIn: 3600,
      url: LINK,
    });
    expect(storageCalls()).toHaveLength(3);
    for (const call of storageCalls()) expect(call.path).toContain("/environments/staging/");
  });

  it.each([[["--expires", "2h"]], [["--expires", "3600"]], [[]]])(
    "[467.4] rejects the expiry arguments %j",
    async (args) => {
      expectFailure(await link(...args), "--expires");
      expect(storageCalls()).toHaveLength(0);
    }
  );

  it("[467.5] reports a file that does not exist and exits nonzero", async () => {
    for (const result of [
      await run(StorageDownload, ["invoices", "missing.pdf"]),
      await run(StorageLink, ["invoices", "missing.pdf", "--expires", "1h"]),
    ]) {
      expectFailure(result, "missing.pdf", "invoices");
    }
    expect(posts()).toHaveLength(0);
    expect(localFiles()).toEqual([]);
  });

  it("[467.6] removes the partial file after an interrupted download", async () => {
    await serve((_req, res) => sendTwoBytes(res, () => res.destroy()));
    expectFailure(await get(), "stopped before the end");
    expect(downloads()).toHaveLength(1);
    expect(localFiles()).toEqual([]);
  });

  it("[467.7] refuses a link when the server denies access", async () => {
    links = forbidden;
    const result = await link("--expires", "1h");
    expectFailure(result, "Owner or Admin");
    expect(posts()).toHaveLength(1);
    expect(result.stdout).not.toContain("/storage/links/");
  });

  it("[467.8] refuses a download when the user is not a workspace Owner or Admin", async () => {
    buckets = forbidden;
    objects = forbidden;
    links = forbidden;
    expectFailure(await get(), "Owner or Admin");
    expect(downloads()).toHaveLength(0);
    expect(localFiles()).toEqual([]);
  });

  it("[467.9] completes a download and never prints the 60-second link", async () => {
    const results = [await get(), await get("--json", "--yes")];
    for (const { error } of results) expect(error).toBeNull();

    download = () => {
      throw Object.assign(new TypeError("fetch failed for " + LINK), { cause: new Error(LINK) });
    };
    const failed = await get("--yes");
    expectFailure(failed);
    expect((failed.error as { cause?: unknown }).cause).toBeUndefined();

    // A malformed answer must not put a part of the link in the parse error.
    links = () =>
      new Response(LINK, { status: 201, headers: { "content-type": "application/json" } });
    const malformed = await get("--yes");
    expectFailure(malformed);
    expect(malformed.error?.message).not.toContain("https:");

    for (const { error, stdout } of [...results, failed, malformed]) {
      expect(stdout + String(error?.stack)).not.toContain("/storage/links/");
      expect(stdout + String(error?.stack)).not.toContain("secret-token");
    }
    expect(downloads()).toHaveLength(3);
    for (const call of downloads()) {
      expect(Object.keys(call.headers).map((key) => key.toLowerCase())).not.toContain("authorization");
    }
  });

  it.each([
    ["15m", 900],
    ["1h", 3600],
    ["1d", 86_400],
    ["7d", 604_800],
  ])("[467.10] sends the lifetime for the expiry value %s", async (value, seconds) => {
    const { error } = await link("--expires", value);
    expect(error).toBeNull();
    expect(posts().map((c) => c.body.expiresIn)).toEqual([seconds]);
  });

  it("[467.11] writes the download to a selected path and prints JSON", async () => {
    const { error, stdout } = await get("--out", "copy.pdf", "--env", "staging", "--json");

    expect(error).toBeNull();
    expect(JSON.parse(stdout)).toEqual({
      service: "my-api",
      environment: "staging",
      tenant: "default",
      bucket: "invoices",
      file: FILE,
      path: local("copy.pdf"),
      bytes: 5,
    });
    expect(localFiles()).toEqual(["copy.pdf"]);
    expect(fs.readFileSync(local("copy.pdf")).equals(BYTES)).toBe(true);
  });

  it("[467.12] selects the file with the exact name from all result pages", async () => {
    objects = (call) =>
      call.query.get("cursor") === "page-2"
        ? page([object(FILE)])
        : page([object("old/" + FILE, { id: OTHER_ID })], "page-2");

    const { error } = await link("--expires", "1h");

    expect(error).toBeNull();
    expect(posts().map((c) => c.path)).toEqual([LINKS_PATH]);
    const lists = calls.filter((c) => c.path.endsWith("/objects"));
    expect(lists.map((c) => Object.fromEntries(c.query))).toEqual([
      { filter: FILE, limit: "1000" },
      { filter: FILE, limit: "1000", cursor: "page-2" },
    ]);
  });

  it("[467.12] stops when the server repeats or omits a page cursor", async () => {
    objects = () => page([], "again");
    expectFailure(await link("--expires", "1h"), "unexpected storage response");
    expect(calls.filter((c) => c.path.endsWith("/objects"))).toHaveLength(2);

    objects = () => json(200, { objects: [], count: 0, hasMore: true, nextCursor: null });
    expectFailure(await link("--expires", "1h"), "unexpected storage response");
    expect(posts()).toHaveLength(0);
  });

  it("[467.12] refuses an ID that changes the request path and a file with no version", async () => {
    for (const extra of [{ id: ".." }, { versionId: ".." }, { versionId: null }, { size: "5" }]) {
      objects = () => page([object(FILE, extra)]);
      // eslint-disable-next-line no-await-in-loop
      expectFailure(await link("--expires", "1h"));
    }
    buckets = () => json(200, { buckets: [{ id: "..", name: "invoices", isPublic: false }] });
    expectFailure(await link("--expires", "1h"), "unexpected storage response");
    expect(posts()).toHaveLength(0);
  });

  it("[467.13] keeps an existing local file until a full download replaces it", async () => {
    const prompt = jest.spyOn(inquirer, "prompt");
    const content = () => fs.readFileSync(local("january.pdf"));
    fs.writeFileSync(local("january.pdf"), "old");

    expectFailure(await get(), "--yes");
    expect(posts()).toHaveLength(0);
    expect(content().toString()).toBe("old");

    setTerminal(true);
    expectFailure(await get("--json"), "--yes");
    expect(prompt).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(0);

    let complete = false;
    await serve((_req, res) => {
      if (complete) res.end(BYTES);
      else sendTwoBytes(res, () => res.destroy());
    });
    expectFailure(await get("--yes"));
    expect(content().toString()).toBe("old");
    expect(localFiles()).toEqual(["january.pdf"]);

    complete = true;
    expectSuccess(await get("--yes"));
    expect(content().equals(BYTES)).toBe(true);
    expect(localFiles()).toEqual(["january.pdf"]);
  });

  it("[467.13] asks in a terminal before the links request", async () => {
    fs.writeFileSync(local("january.pdf"), "old");
    setTerminal(true);
    const prompt = jest.spyOn(inquirer, "prompt").mockImplementation((async () => {
      expect(posts()).toHaveLength(0);
      return { ok: false };
    }) as unknown as typeof inquirer.prompt);

    const declined = await get();
    expect(declined.error).toBeNull();
    expect(declined.stdout).toContain("Cancelled.");
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(posts()).toHaveLength(0);
    expect(fs.readFileSync(local("january.pdf"), "utf8")).toBe("old");

    prompt.mockImplementation((async () => ({ ok: true })) as unknown as typeof inquirer.prompt);
    expectSuccess(await get());
    expect(fs.readFileSync(local("january.pdf")).equals(BYTES)).toBe(true);
  });

  it.each([
    PROVIDER_URL,
    "https://user:password@api.apso.dev/storage/links/cloudflarestorage",
    "https://api.apso.dev/storage/links/../cloudflarestorage",
    "cloudflarestorage",
  ])("[467.14] refuses the link %s that is not on the platform server", async (url) => {
    links = (call) => json(201, { url, expiresIn: call.body.expiresIn });
    for (const result of [await link("--expires", "1h"), await get()]) {
      expectFailure(result);
      expect(result.stdout + String(result.error?.stack)).not.toContain("cloudflarestorage");
    }
    expect(calls.filter((c) => c.url.includes("cloudflarestorage"))).toHaveLength(0);
    expect(localFiles()).toEqual([]);
  });

  it("[467.14] refuses a link with a different lifetime", async () => {
    links = () => json(201, { url: LINK, expiresIn: 60 });
    const result = await link("--expires", "1h");
    expectFailure(result);
    expect(result.stdout).not.toContain("/storage/links/");
  });

  it("[467.15] stops a download that receives no bytes for 30 seconds", async () => {
    await serve((_req, res) => sendTwoBytes(res));
    jest.useFakeTimers({
      doNotFake: [
        "Date", "hrtime", "nextTick", "performance", "queueMicrotask",
        "setImmediate", "clearImmediate", "setInterval", "clearInterval",
      ],
    });
    let settled = false;
    const running = get().then((result) => {
      settled = true;
      return result;
    });
    await partialFile();
    jest.advanceTimersByTime(29_000);
    await new Promise((resolve) => {
      realSetTimeout(resolve, 50);
    });
    expect(settled).toBe(false);
    jest.advanceTimersByTime(1000);
    // oclif waits on its own timer after a failed command.
    jest.useRealTimers();

    expectFailure(await running, "30 seconds");
    expect(localFiles()).toEqual([]);
  });

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as [NodeJS.Signals, number][])("[467.16] removes the partial file when the user stops the command with %s", async (signal, code) => {
    await serve((_req, res) => sendTwoBytes(res));
    const before = process.listenerCount(signal);
    const running = get();
    await partialFile();
    expect(process.listenerCount(signal)).toBe(before + 1);
    process.emit(signal);

    const { error } = await running;
    expect(error?.oclif?.exit).toBe(code);
    expect(localFiles()).toEqual([]);
    expect(process.listenerCount(signal)).toBe(before);
  });

  it("[467.17] prints the target service and environment before each result", async () => {
    for (const { error, stdout } of [await get(), await link("--expires", "1h")]) {
      expect(error).toBeNull();
      const result = stdout.indexOf("january.pdf");
      for (const target of ["my-api", "production"]) {
        expect(stdout.indexOf(target)).toBeGreaterThan(-1);
        expect(stdout.indexOf(target)).toBeLessThan(result);
      }
    }
  });

  it.each([302, 404, 503])("[467.18] reports a link request with the status %d", async (status) => {
    const requests: string[] = [];
    await serve((req, res) => {
      requests.push(String(req.url));
      res.writeHead(status, status === 302 ? { location: "/redirect-target" } : {});
      res.end("redirect-target");
    });
    const result = await get();
    expectFailure(result, String(status));
    expect(requests).toEqual(["/storage/links/secret-token"]);
    expect(result.stdout + String(result.error?.stack)).not.toContain("redirect-target");
    expect(localFiles()).toEqual([]);
  });

  it("[467.19] reports a bucket that does not exist", async () => {
    for (const answer of [buckets, archived]) {
      buckets = answer;
      for (const result of [
        // eslint-disable-next-line no-await-in-loop
        await run(StorageDownload, ["reports", "a.pdf"]),
        // eslint-disable-next-line no-await-in-loop
        await run(StorageLink, ["reports", "a.pdf", "--expires", "1h"]),
      ]) {
        expectFailure(result, "reports", "apso storage list");
      }
    }
    expect(posts()).toHaveLength(0);
  });

  it.each(["reports/", "reports/..", "reports/.", "reports/..\\a.pdf", "reports/a\0.pdf"])(
    "[467.20] refuses the default local name of %j",
    async (name) => {
      objects = () => page([object(name)]);
      expectFailure(await run(StorageDownload, ["invoices", name]), "--out");
      expect(posts()).toHaveLength(0);
      expect(localFiles()).toEqual([]);
    }
  );

  it("[467.21] sends the --tenant value in the tenant path segment", async () => {
    expectSuccess(await get("--tenant", "acme"));
    expectSuccess(await link("--expires", "1h", "--tenant", "acme"));
    expect(storageCalls()).toHaveLength(6);
    for (const call of storageCalls()) expect(call.path).toContain("/tenants/acme/storage/buckets");
  });

  it.each(["reports", "missing/copy.pdf", "copy.pdf/"])(
    "[467.22] refuses the local path %s that cannot receive the file",
    async (out) => {
      fs.mkdirSync(local("reports"));
      expectFailure(await get("--out", out), out);
      expect(posts()).toHaveLength(0);
      expect(localFiles()).toEqual(["reports"]);
    }
  );

  it.each([2, 9])("[467.23] refuses a download of %d bytes for a file of 5 bytes", async (count) => {
    await serve((_req, res) => {
      res.end(Buffer.alloc(count, 1));
    });
    expectFailure(await get());
    expect(downloads()).toHaveLength(1);
    expect(localFiles()).toEqual([]);
  });

  it("[467.23] compares the count with Content-Length when the file has no size", async () => {
    objects = () => page([object(FILE, { size: null })]);
    download = () => new Response(BYTES, { headers: { "content-length": "9" } });
    expectFailure(await get());
    expect(localFiles()).toEqual([]);

    download = () => new Response(BYTES);
    expectSuccess(await get());
    expect(fs.readFileSync(local("january.pdf")).equals(BYTES)).toBe(true);
  });
});
