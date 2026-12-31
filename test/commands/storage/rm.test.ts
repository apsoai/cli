import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import * as fs from "fs";
import inquirer from "inquirer";
import * as os from "os";
import * as path from "path";
import { Readable } from "stream";

jest.mock("../../../src/lib/telemetry/telemetry");

import StorageRm from "../../../src/commands/storage/rm";

const root = path.resolve(__dirname, "../../..");
const APP = "https://app.apso.cloud";
const SERVER = "https://api.apso.dev";
const BUCKETS =
  "/workspaces/42/services/100/environments/production/tenants/default/storage/buckets";
const BUCKET_ID = "11111111-1111-4111-8111-111111111111";
const FILE_ID = "22222222-2222-4222-8222-222222222222";
const VERSION_ID = "33333333-3333-4333-8333-333333333333";
const OTHER_ID = "44444444-4444-4444-8444-444444444444";
const FILE = "2026/january.pdf";
const OTHER_FILE = "old/2026/january.pdf";
const REMOVAL_PATH = BUCKETS + "/" + BUCKET_ID + "/objects/" + FILE_ID;

type Call = {
  origin: string;
  path: string;
  query: Record<string, string>;
  method: string;
  headers: Record<string, string>;
};
type Result = { error: (Error & { oclif?: { exit?: number } }) | null; stdout: string };
type Handler = (call: Call) => Response;

const realFetch = global.fetch;
let savedEnv: NodeJS.ProcessEnv;
let savedExitCode: typeof process.exitCode;
let restores: (() => void)[];
let dir: string;
let calls: Call[];
let prompt: ReturnType<typeof mockPrompt>;
// The answers of the platform server. Each test replaces the ones it needs.
let buckets: Handler;
let objects: Handler;
let removal: Handler;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const bucketList = (id = BUCKET_ID, archivedAt: string | null = null) => () =>
  json(200, {
    // eslint-disable-next-line camelcase
    buckets: [{ id, name: "invoices", isPublic: false, archived_at: archivedAt }],
  });

const object = (name: string, id = FILE_ID) => ({ id, name, versionId: VERSION_ID, size: 5 });

const page = (list: unknown[], hasMore = false, nextCursor: string | null = null) =>
  json(200, { objects: list, count: list.length, hasMore, nextCursor });

const storageCalls = () => calls.filter((c) => c.path.includes("/storage/buckets"));
const lists = () => calls.filter((c) => c.path.endsWith("/objects"));
const deletes = () => calls.filter((c) => c.method === "DELETE");

const forbidden = () => json(403, { statusCode: 403, message: "Forbidden" });

// Replaces a property for one test.
const override = (target: object, key: string, value: unknown) => {
  const saved = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true });
  restores.push(() => {
    if (saved) Object.defineProperty(target, key, saved);
    else delete (target as Record<string, unknown>)[key];
  });
};

const mockPrompt = (ok: boolean) =>
  jest.spyOn(inquirer, "prompt").mockImplementation((async () => ({ ok })) as unknown as typeof inquirer.prompt);

async function run(...args: string[]): Promise<Result> {
  const lines: string[] = [];
  const log = jest.spyOn(StorageRm.prototype, "log").mockImplementation((line) => {
    lines.push(String(line));
  });
  let error: Result["error"] = null;
  try {
    await StorageRm.run(args, root);
  } catch (error_) {
    error = error_ as Error;
  }
  log.mockRestore();
  return { error, stdout: lines.join("\n") };
}

const rm = (...flags: string[]) => run("invoices", FILE, ...flags);

const expectFailure = ({ error }: Result, ...texts: string[]) => {
  expect(error).not.toBeNull();
  // oclif exits with 1 for an error that has no exit code.
  expect(error?.oclif?.exit ?? 1).toBeGreaterThan(0);
  for (const text of texts) expect(error?.message).toContain(text);
};

const expectOneRemoval = () => {
  expect(deletes()).toHaveLength(1);
  expect(deletes()[0]).toMatchObject({ origin: SERVER, path: REMOVAL_PATH, query: { version: "all" } });
};

describe("apso storage rm (#479)", () => {
  beforeEach(() => {
    savedEnv = { ...process.env };
    // oclif sets process.exitCode for each error, which would fail the jest run.
    savedExitCode = process.exitCode;
    for (const key of Object.keys(process.env)) {
      if (/^APSO_|^CI$|R2|CLOUDFLARE/.test(key)) delete process.env[key];
    }
    restores = [];
    override(process.stdin, "isTTY", true);
    override(process.stdout, "isTTY", true);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-rm-"));
    process.env.APSO_CONFIG_DIR = dir;
    process.env.APSO_CACHE_DIR = path.join(dir, "cache");
    process.env.APSO_API_URL = APP;
    jest.spyOn(process, "cwd").mockReturnValue(dir);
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
    fs.mkdirSync(path.join(dir, ".apso"));
    fs.writeFileSync(
      path.join(dir, ".apso", "link.json"),
      JSON.stringify({
        workspaceId: "42",
        workspaceSlug: "my-team",
        serviceId: "100",
        serviceSlug: "my-api",
        linkedAt: "2026-01-01T00:00:00.000Z",
      })
    );

    calls = [];
    prompt = mockPrompt(true);
    buckets = bucketList();
    objects = () => page([object(FILE)]);
    removal = () => json(200, { success: true });
    global.fetch = jest.fn(async (input: unknown, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const call: Call = {
        origin: url.origin,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        method: init.method ?? "GET",
        headers: { ...(init.headers as Record<string, string>) },
      };
      calls.push(call);
      if (call.method === "DELETE") return removal(call);
      if (call.path.endsWith("/objects")) return objects(call);
      if (call.path.endsWith("/storage/buckets")) return buckets(call);
      if (call.path === "/api/services") {
        return json(200, { data: [{ id: 100, slug: "my-api", name: "My API" }] });
      }
      if (call.path === "/api/auth/cli/refresh") return json(401, { message: "Unauthorized" });
      return json(400, { message: "Unexpected request: " + call.path });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    jest.useRealTimers();
    global.fetch = realFetch;
    jest.restoreAllMocks();
    for (const restore of restores.reverse()) restore();
    process.env = savedEnv;
    process.exitCode = savedExitCode;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("[479.1] removes one file after confirmation", async () => {
    const { error, stdout } = await rm();
    expect(error).toBeNull();
    expect(prompt).toHaveBeenCalledTimes(1);
    const [question] = prompt.mock.calls[0][0] as unknown as { message: string; default: boolean }[];
    expect(question.default).toBe(false);
    for (const text of ["file", FILE, "invoices", "my-api", "production", "default", "all its versions"]) {
      expect(question.message).toContain(text);
    }
    expectOneRemoval();
    expect(deletes()[0].headers.Authorization).toBe("Bearer token-1");
    for (const text of ["Removed the file", FILE, "invoices"]) expect(stdout).toContain(text);
  });

  it("[479.2] removes one file with --yes and no prompt", async () => {
    override(process.stdin, "isTTY", false);
    const { error } = await rm("--yes");
    expect(error).toBeNull();
    expect(prompt).not.toHaveBeenCalled();
    expectOneRemoval();
  });

  it("[479.3] prints the removal result as JSON", async () => {
    const { error, stdout } = await rm("--yes", "--json");
    expect(error).toBeNull();
    expect(JSON.parse(stdout)).toEqual({
      service: "my-api",
      environment: "production",
      tenant: "default",
      bucket: "invoices",
      file: FILE,
      removed: true,
    });
  });

  it("[479.4] selects the environment and the tenant with flags", async () => {
    const { error, stdout } = await rm("--yes", "--env", "staging", "--tenant", "acme");
    expect(error).toBeNull();
    expect(storageCalls().map((c) => c.method)).toEqual(["GET", "GET", "DELETE"]);
    for (const call of storageCalls()) {
      expect(call.path).toContain("/environments/staging/tenants/acme/storage/buckets");
    }
    expect(stdout).toContain("staging");
    expect(stdout).toContain("acme");
  });

  it("[479.5] keeps the file when the user declines the prompt", async () => {
    prompt = mockPrompt(false);
    const { error, stdout } = await rm();
    expect(error).toBeNull();
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(stdout).toContain("Cancelled.");
    expect(deletes()).toHaveLength(0);
  });

  const nonInteractive: [string, () => void][] = [
    ["stdin.isTTY=false", () => override(process.stdin, "isTTY", false)],
    ["stdout.isTTY=false", () => override(process.stdout, "isTTY", false)],
    ["CI=true", () => { process.env.CI = "true"; }],
    ["APSO_NONINTERACTIVE=1", () => { process.env.APSO_NONINTERACTIVE = "1"; }],
  ];
  it.each(nonInteractive)("[479.6] refuses a removal without --yes when %s", async (_condition, apply) => {
    apply();
    const result = await rm();
    expectFailure(result, "Running non-interactively", "--yes");
    expect(result.error?.oclif?.exit).toBe(2);
    expect(prompt).not.toHaveBeenCalled();
    expect(deletes()).toHaveLength(0);
  });

  it.each([[["invoices", "--yes"]], [["invoices", "", "--yes"]]])(
    "[479.7] refuses a removal with the arguments %j",
    async (args) => {
      expectFailure(await run(...args), "file", "does not remove a bucket");
      expect(storageCalls()).toHaveLength(0);
    }
  );

  it("[479.8] does not read the file argument from standard input", async () => {
    override(process, "stdin", Readable.from([FILE + "\n"]));
    expectFailure(await run("invoices", "--yes"), "file");
    expect(storageCalls()).toHaveLength(0);
  });

  it.each([
    ["GET", 0],
    ["DELETE", 1],
  ])("[479.9] refuses a removal when the server denies a %s request", async (method, count) => {
    if (method === "GET") buckets = forbidden;
    else removal = forbidden;
    const result = await rm("--yes", "--json");
    expectFailure(result, "Owner or Admin", "deploy access");
    expect(deletes()).toHaveLength(count);
    expect(result.stdout).toBe("");
  });

  it("[479.10] refuses a removal when the bucket does not exist", async () => {
    expectFailure(await run("reports", FILE), "reports", "apso storage list");
    expect(prompt).not.toHaveBeenCalled();
    expect(deletes()).toHaveLength(0);
  });

  it("[479.11] refuses a removal when the file does not exist", async () => {
    objects = () => page([object(OTHER_FILE, OTHER_ID)]);
    expectFailure(await rm(), FILE, "invoices");
    expect(prompt).not.toHaveBeenCalled();
    expect(deletes()).toHaveLength(0);
  });

  it("[479.12] removes only the file with the exact name from all result pages", async () => {
    objects = (call) =>
      call.query.cursor === "page-2" ? page([object(FILE)]) : page([object(OTHER_FILE, OTHER_ID)], true, "page-2");
    const { error } = await rm("--yes");
    expect(error).toBeNull();
    expect(lists().map((c) => c.query)).toEqual([
      { filter: FILE, limit: "1000" },
      { filter: FILE, limit: "1000", cursor: "page-2" },
    ]);
    expectOneRemoval();
  });

  it("[479.13] refuses a removal when the login is expired", async () => {
    buckets = () => json(401, { message: "Unauthorized" });
    expectFailure(await rm("--yes"), "apso login");
    expect(calls.filter((c) => c.path === "/api/auth/cli/refresh")).toMatchObject([
      { origin: APP, method: "POST" },
    ]);
    expect(deletes()).toHaveLength(0);
  });

  it.each([
    [409, "Upload is still pending", 1],
    [503, "Storage unavailable", 3],
  ])("[479.14] reports a removal that the server answers with %i", async (status, message, count) => {
    removal = () => json(status, { statusCode: status, message });
    // The client waits between the DELETE requests after a 5xx status.
    jest.useFakeTimers({ doNotFake: ["Date", "nextTick", "queueMicrotask", "setImmediate"] });
    const state = { done: false };
    const pending = rm("--yes").finally(() => {
      state.done = true;
    });
    while (!state.done) {
      // eslint-disable-next-line no-await-in-loop
      await jest.advanceTimersByTimeAsync(1000);
    }
    const result = await pending;
    expectFailure(result, message);
    expect(result.stdout).not.toContain("Removed the file");
    expect(deletes()).toHaveLength(count);
  });

  it("[479.15] reports a failure when the response does not confirm the removal", async () => {
    removal = () => json(200, {});
    const result = await rm("--yes", "--json");
    expectFailure(result, "unexpected");
    expect(result.stdout).toBe("");
  });

  it.each([
    ["bucket", 0],
    ["file", 1],
  ])("[479.16] refuses a %s id that changes the request path", async (kind, count) => {
    if (kind === "bucket") buckets = bucketList("..");
    else objects = () => page([object(FILE, "..")]);
    expectFailure(await rm("--yes"), "unexpected");
    expect(lists()).toHaveLength(count);
    expect(deletes()).toHaveLength(0);
  });

  it("[479.17] refuses JSON output without --yes in a terminal", async () => {
    const result = await rm("--json");
    expectFailure(result, "--yes");
    expect(prompt).not.toHaveBeenCalled();
    expect(result.stdout).toBe("");
    expect(storageCalls()).toHaveLength(0);
  });

  it("[479.18] refuses a removal when the bucket is archived", async () => {
    buckets = bucketList(BUCKET_ID, "2026-12-01T00:00:00.000Z");
    expectFailure(await rm("--yes"), "invoices", "apso storage list");
    expect(deletes()).toHaveLength(0);
  });

  it.each([
    [null, 1],
    ["same-1", 2],
  ])("[479.19] stops when each object list page has the cursor %j", async (cursor, count) => {
    objects = () => page([object(OTHER_FILE, OTHER_ID)], true, cursor);
    expectFailure(await rm("--yes"), "unexpected");
    expect(lists()).toHaveLength(count);
    expect(deletes()).toHaveLength(0);
  });
});
