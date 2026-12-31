import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from "@jest/globals";
import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  ALL,
  API_KEY,
  AUTH,
  BOOTSTRAP,
  BUCKET_ID,
  FILE_TOOLS,
  Json,
  PROJECT,
  Platform,
  SIGNED_IN,
  Service,
  ToolResult,
  apsorc,
  compile,
  generate,
  projectFiles,
  read,
  rsaKey,
  scaffoldApi,
  serviceProject,
  startIssuer,
  startPlatform,
  startService,
  storageWith,
  tryGenerate,
  validate,
  writeProject,
} from "../helpers/storage-mcp";
import { buildModel, connectMcp, createReport, runAccessCases, startIssuer as startAccessIssuer, startStorageStub } from "../../src/lib/access";
import { parseApsorcV2 } from "../../src/lib/apsorc-parser";
import type { StorageOperation, StoragePolicy } from "../../src/lib/storage";
import { resolveJwtAuth } from "../../src/lib/types/auth";

// apsoai/cli#469, #500, #501 and #512: the storage tools of a generated TypeScript service, over hosted MCP.
jest.setTimeout(180_000);

const OPERATOR = "operator-session-fixture";
const KEY = { "x-api-key": API_KEY };
const BYTES = Buffer.from([0x00, 0xff, 0x10]);
const SESSION = { "x-apso-operator-token": OPERATOR };
const LINK_TOOL = "create_file_link";
const REPORT = { name: "report.bin" };

const MCP_PROJECT = { ...PROJECT, mcp: true };

let platform: Platform;
let issuer: Awaited<ReturnType<typeof startIssuer>>;
const projects: string[] = [];
const services: Service[] = [];

const project = (schema: Json): string => {
  const dir = serviceProject(schema);
  projects.push(dir);
  return dir;
};
const setSchema = (dir: string, schema: Json) => fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(schema));

/** Generate, check the types with the compiler of the project, and compile. */
async function build(dir: string): Promise<string> {
  const output = await generate(dir);
  expect(output).not.toContain("Skipped compilation");
  compile(dir);
  return output;
}

const config = (over: Json = {}): string =>
  JSON.stringify({ apiUrl: platform.url, workspaceId: "10", serviceId: "20", environment: "staging", buckets: { invoices: BUCKET_ID }, ...over });

async function start(dir: string, over?: Record<string, string | undefined>, previous?: Service): Promise<Service> {
  const service = await startService(dir, {
    APSO_API_KEY: API_KEY,
    AUTH_JWKS_URI: issuer.url,
    APSO_STORAGE_CONFIG: config(),
    APSO_STORAGE_SIGNING_KEY: platform.signingKey,
    ...over,
  }, previous);
  if (!previous) services.push(service);
  return service;
}

/** A signed-in user of tenant "default", with no permissions claim and no scope claim. */
const user = (claims: Json = {}) => issuer.user({ tenant: "default", ...claims });
/** A user with the tenant claim "org_1" and each storage permission. The storage tenant is always "default". */
const member = (claims: Json = {}) => user({ tenant: "org_1", permissions: ALL, ...claims });
const status = async (service: Service, address: string, method = "GET", headers: Record<string, string> = {}) => {
  const response = await fetch(service.url + address, { method, headers });
  return response.status;
};
/** The tools/call result is an error. */
const failed = async (result: Promise<ToolResult>) => {
  const { isError } = await result;
  return isError;
};
/** Expect an error result with this status and no link. */
const expectRefused = async (result: Promise<ToolResult>, code: number) => {
  const { isError, body, text } = await result;
  expect([isError, body?.status]).toEqual([true, code]);
  expect(text).not.toContain("http");
};
/** Expect a result with the last link that the platform fixture issued, and return the link. */
const expectLink = async (result: Promise<ToolResult> | ToolResult): Promise<string> => {
  const { isError, body } = await result;
  expect(isError).toBe(false);
  expect(platform.issued.size).toBeGreaterThan(0);
  expect(body.url).toBe([...platform.issued.keys()].pop());
  return body.url;
};
/** Fetch a link with no credential. */
const fetchLink = async (link: string) => {
  const response = await fetch(link);
  return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
};
/** The recorded requests of GET /Projects. */
const projectRequests = async (from: Service, at?: string) => {
  await from.settle();
  return from.seen.filter((item) => (!at || item.at === at) && item.method === "GET" && item.url.startsWith("/Projects"));
};
/** The platform authorizes the operator session. */
const prepareLinks = () => {
  platform.operators.set(OPERATOR, 200);
};
/** The sign-in metadata that an MCP client reads. */
const metadata = async (service: Service) => {
  const response = await fetch(service.url + "/.well-known/oauth-protected-resource/mcp");
  return response.text();
};
const guards = (files: Record<string, string>) => Object.entries(files).filter(([file]) => file.startsWith("src/autogen/guards/"));
const names = () => platform.files.map((file) => file.name);
const count = (text: string, part: string) => text.split(part).length - 1;
const url = (apiUrl: string) => () => config({ apiUrl });
const tool = (name: string): Json => {
  if (name === "list_files") return {};
  return name === "upload_file" ? { name: "report.bin", content: BYTES.toString("base64") } : { name: "report.bin" };
};

/** Expect that a service caller at /mcp/internal can use no storage tool. */
const expectNoStorage = async (service: Service, caller: Record<string, string>) => {
  for (const name of FILE_TOOLS) {
    // eslint-disable-next-line no-await-in-loop -- one call at a time
    await expectRefused(service.call("/mcp/internal", caller, name, tool(name)), 403);
  }
  const link = await service.call("/mcp/internal", caller, LINK_TOOL, REPORT);
  expect(link.isError).toBe(true);
  expect(link.text).not.toContain("http");
  expect(platform.requests).toEqual([]);
};
/** Expect that /mcp refuses the operator session with this credential. */
const expectNoUser = async (service: Service, credential: Record<string, string>) => {
  platform.put("report.bin", BYTES);
  const caller = { ...credential, ...SESSION };
  expect(await service.listStatus("/mcp", caller)).toBe(401);
  expect(await service.callStatus("/mcp", caller, LINK_TOOL, REPORT)).toBe(401);
  expect(platform.requests).toEqual([]);
};
/** Run scripts/storage-validate.mjs. The run is asynchronous, because the platform fixture answers from this process. */
const validateStorage = (address: string, token: string) =>
  new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    // The environment has no CI and no APSO_STORAGE_VALIDATE_BUCKET.
    const env = { PATH: process.env.PATH ?? "", APSO_STORAGE_VALIDATE_URL: address, APSO_STORAGE_VALIDATE_TOKEN: token };
    const child = spawn(process.execPath, [path.join(__dirname, "../../scripts/storage-validate.mjs")], { env });
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        output += chunk;
      });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });

beforeAll(async () => {
  [platform, issuer] = await Promise.all([startPlatform(), startIssuer()]);
});
beforeEach(() => platform.reset());
/** Each service holds a database in memory, so stop it as soon as its tests are done. */
const stopServices = async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
};
afterAll(async () => {
  try {
    await stopServices();
  } finally {
    platform?.close();
    issuer?.close();
    for (const dir of projects) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("a service with storage and entity tools", () => {
  let dir: string;
  let service: Service;
  beforeAll(async () => {
    dir = project(apsorc({ entities: [MCP_PROJECT] }));
    await build(dir);
    service = await start(dir);
  });
  afterAll(stopServices);
  beforeEach(() => {
    service.seen.length = 0;
  });

  test("[469.1] uploads and downloads a file through hosted MCP", async () => {
    const caller = user();
    const upload = await service.call("/mcp", caller, "upload_file", tool("upload_file"));
    expect(upload.isError).toBe(false);
    expect(platform.files.map(({ name, versions }) => [name, versions.map((version) => version.bytes)])).toEqual([["report.bin", [BYTES]]]);
    const [sent] = platform.requests;
    expect(sent.url).toContain(`/tenants/default/storage/buckets/${BUCKET_ID}/objects`);
    expect(sent.header!.alg).toBe("ES256");
    const { iat, exp, ...claims } = sent.claims!;
    expect(exp - iat).toBe(60);
    expect(claims).toEqual({
      iss: "apso:service:20:staging",
      aud: "apso-storage",
      serviceId: "20",
      environmentId: "staging",
      tenantId: "default",
      sub: "user_1",
    });

    const download = await service.call("/mcp", caller, "download_file", { name: "report.bin" });
    expect(download.isError).toBe(false);
    expect(Buffer.from(download.body.content, "base64")).toEqual(BYTES);
    const request = platform.requests.find((item) => item.url.endsWith("/download"));
    expect(request!.token).toBeDefined();
    expect(new Set(platform.requests.map((item) => item.token)).size).toBe(platform.requests.length);
  });

  test("[469.2] lists the files of the provisioned bucket", async () => {
    const [a] = platform.put("a.txt", "a");
    const [b] = platform.put("b.txt", "b");
    const { isError, body } = await service.call("/mcp", user(), "list_files");
    expect(isError).toBe(false);
    expect(body.objects.map((object: Json) => [object.name, object.versionId])).toEqual([["a.txt", a], ["b.txt", b]]);
  });

  test("[469.4] ignores a scope in the arguments", async () => {
    platform.put("private.txt", "private");
    const scope = { tenant: "t2", workspace: "11", service: "21", environment: "production", bucket: "other" };
    expect(await failed(service.call("/mcp", user(), "download_file", { name: "private.txt", ...scope }))).toBe(false);
    expect(await failed(service.call("/mcp", user(), "list_files", scope))).toBe(false);
    expect(platform.requests.length).toBeGreaterThanOrEqual(2);
    for (const request of platform.requests) {
      expect(request.url).toContain(`/workspaces/10/services/20/environments/staging/tenants/default/storage/buckets/${BUCKET_ID}/`);
      expect(request.claims).toMatchObject({ tenantId: "default", serviceId: "20", environmentId: "staging" });
    }
  });

  test("[469.8] deletes only the selected version", async () => {
    const [older, current] = platform.put("report.bin", "old", "new");
    expect(await failed(service.call("/mcp", user(), "delete_file", { name: "report.bin", version: older }))).toBe(false);
    expect(platform.files.map((file) => file.versions.map((version) => version.id))).toEqual([[current]]);
  });

  test("[501.1] uploads, lists and downloads a file with a plain user token", async () => {
    const caller = user();
    const upload = await service.call("/mcp", caller, "upload_file", tool("upload_file"));
    expect(upload.isError).toBe(false);
    expect(platform.files.map(({ name, versions }) => [name, versions.map((version) => version.bytes)])).toEqual([["report.bin", [BYTES]]]);

    const list = await service.call("/mcp", caller, "list_files");
    expect(list.isError).toBe(false);
    expect(list.body.objects.map((object: Json) => [object.name, object.versionId])).toEqual([["report.bin", platform.files[0].versions[0].id]]);

    const download = await service.call("/mcp", caller, "download_file", { name: "report.bin" });
    expect(download.isError).toBe(false);
    expect(Buffer.from(download.body.content, "base64")).toEqual(BYTES);
    for (const request of platform.requests) expect(request.claims).toMatchObject({ tenantId: "default" });
  });

  test("[501.2] deletes one file version with the plain token of a second user", async () => {
    const [older, current] = platform.put("report.bin", "old", "new");
    const { isError } = await service.call("/mcp", user({ sub: "user_2" }), "delete_file", { name: "report.bin", version: older });
    expect(isError).toBe(false);
    expect(platform.files.map((file) => file.versions.map((version) => version.id))).toEqual([[current]]);
    expect(platform.requests[0].claims).toMatchObject({ tenantId: "default", sub: "user_2" });
  });

  test("[501.3] passes the storage validation script with a plain user token", async () => {
    const { code, output } = await validateStorage(service.url + "/mcp", user().authorization.replace("Bearer ", ""));
    expect(output).toContain("Production validation: pass");
    for (const step of ["Read the service version", "Upload a file", "Download and compare the file", "Delete the uploaded version"])
      expect(output).toContain(`- ${step}: pass\n`);
    expect(code).toBe(0);
    // The file was uploaded and then deleted.
    expect(platform.requests.some((request) => request.url.includes("/objects?") && request.method !== "GET")).toBe(true);
    expect(platform.files).toEqual([]);
  });

  test.each(FILE_TOOLS)("[501.5] refuses %s for a service API key", async (name) => {
    platform.put("report.bin", BYTES);
    const { isError, body } = await service.call("/mcp/internal", KEY, name, tool(name));
    expect([isError, body.status]).toEqual([true, 403]);
    expect(platform.requests).toEqual([]);
  });

  test.each(FILE_TOOLS)("[501.6] returns the refusal of the platform for %s", async (name) => {
    const [initial] = platform.put("report.bin", BYTES);
    platform.denyGrant();
    const { isError, body } = await service.call("/mcp", user(), name, tool(name));
    expect([isError, body.status]).toEqual([true, 403]);
    expect(platform.requests.length).toBeGreaterThanOrEqual(1);
    expect(platform.files.map((file) => [file.name, file.versions.map((version) => version.id)])).toEqual([["report.bin", [initial]]]);
  });

  test("[501.10] ignores a partial list of storage permissions", async () => {
    const { isError } = await service.call("/mcp", user({ permissions: ["storage:list"] }), "upload_file", tool("upload_file"));
    expect(isError).toBe(false);
    expect(platform.files.map(({ name, versions }) => [name, versions.map((version) => version.bytes)])).toEqual([["report.bin", [BYTES]]]);
  });

  describe("file links", () => {
    beforeEach(prepareLinks);

    test("[500.1] creates and fetches a link for an uploaded file", async () => {
      expect(await failed(service.call("/mcp", member(), "upload_file", tool("upload_file")))).toBe(false);
      platform.requests.length = 0;
      const link = await expectLink(service.call("/mcp", { ...member(), ...SESSION }, LINK_TOOL, REPORT));

      const sent = platform.links();
      expect(sent).toHaveLength(1);
      expect(sent[0].headers.authorization).toBe("Bearer " + OPERATOR);
      expect(sent[0].url).toContain("/tenants/default/");
      const [list] = platform.requests;
      expect([list.method, new URL(list.url, platform.url).pathname.endsWith("/objects")]).toEqual(["GET", true]);
      expect(list.claims).toMatchObject({ tenantId: "default", sub: "user_1" });

      expect(await fetchLink(link)).toEqual({ status: 200, bytes: BYTES });
    });

    test("[500.2] lists create_file_link when the request has the operator header", async () => {
      const tools = await service.tools("/mcp", { ...member(), ...SESSION });
      for (const name of [...FILE_TOOLS, LINK_TOOL]) expect(tools.filter((item) => item === name)).toEqual([name]);
    });

    test("[500.3] omits and refuses create_file_link without the operator header", async () => {
      platform.put("report.bin", BYTES);
      const tools = await service.tools("/mcp", member());
      expect(tools).toEqual(expect.arrayContaining(FILE_TOOLS));
      expect(tools).not.toContain(LINK_TOOL);
      await expectRefused(service.call("/mcp", member(), LINK_TOOL, REPORT), 401);
      expect(platform.links()).toEqual([]);
    });

    test.each([401, 403])("[500.4] creates no link when the platform refuses the operator session with %i", async (refused) => {
      platform.put("report.bin", BYTES);
      platform.operators.set(OPERATOR, refused);
      await expectRefused(service.call("/mcp", { ...member(), ...SESSION }, LINK_TOOL, REPORT), refused);
      expect(platform.links().map((request) => request.headers.authorization)).toEqual(["Bearer " + OPERATOR]);
      expect(platform.issued.size).toBe(0);
    });

    test.each([
      ["no operator session", {}],
      ["the operator session in the X-Apso-Operator-Token header", SESSION],
      ["the operator session in the Authorization header", { authorization: "Bearer " + OPERATOR }],
    ] as [string, Record<string, string>][])("[500.6] gives a caller with only the service API key no storage tool: %s", async (_label, session) => {
      platform.put("report.bin", BYTES);
      const caller = { ...KEY, ...session };
      expect(await service.tools("/mcp/internal", caller)).not.toContain(LINK_TOOL);
      await expectNoStorage(service, caller);
    });

    test.each([
      ["no permissions claim", undefined],
      ["each storage permission except storage:download", ALL.filter((permission) => permission !== "storage:download")],
    ] as [string, string[] | undefined][])("[500.9] creates a link for a user without the download permission: %s", async (_label, permissions) => {
      platform.put("report.bin", BYTES);
      await expectLink(service.call("/mcp", { ...member({ permissions }), ...SESSION }, LINK_TOOL, REPORT));
      const sent = platform.links();
      expect(sent.map((request) => request.headers.authorization)).toEqual(["Bearer " + OPERATOR]);
      expect(sent[0].url).toContain("/tenants/default/");
    });

    test("[500.10] keeps the operator session out of project files, configuration and log lines", async () => {
      platform.put("report.bin", BYTES);
      const caller = member();
      const link = await expectLink(service.call("/mcp", { ...caller, ...SESSION }, LINK_TOOL, REPORT));
      await expectRefused(service.call("/mcp", caller, LINK_TOOL, REPORT), 401);
      expect(platform.links()).toHaveLength(1);
      platform.operators.delete(OPERATOR);
      await expectRefused(service.call("/mcp", { ...caller, ...SESSION }, LINK_TOOL, REPORT), 401);
      expect(platform.links()).toHaveLength(2);

      const log = await service.log();
      // The request log is on, so the checks below examine a log with requests.
      expect(read(dir, "src/main.ts")).toContain("useApsoLogging(app)");
      expect(log).toContain(LINK_TOOL);
      for (const [file, text] of Object.entries(projectFiles(dir))) if (text.includes(OPERATOR)) throw new Error(file);
      expect(Object.values(service.env).join("\n")).not.toContain(OPERATOR);
      const tokens = platform.requests.flatMap((request) => request.token ?? []);
      expect(tokens.length).toBeGreaterThan(0);
      const userToken = caller.authorization.replace("Bearer ", "");
      for (const secret of [OPERATOR, link, userToken, platform.signingKey.split("\n")[1], ...tokens]) expect(log).not.toContain(secret);
    });

    test("[500.11] keeps the operator session out of route handler requests", async () => {
      platform.put("report.bin", BYTES);
      const caller = { ...member(), ...SESSION };
      const inHeader = { ...KEY, ...SESSION };
      const inAuthorization = { ...KEY, authorization: "Bearer " + OPERATOR };
      const [list, link] = await service.batch("/mcp", caller, [["list_projects", {}], [LINK_TOOL, REPORT]]);
      expect(list.isError).toBe(false);
      await expectLink(link);
      expect(await failed(service.call("/mcp/internal", inHeader, "list_projects"))).toBe(false);
      expect(await failed(service.call("/mcp/internal", inAuthorization, "list_projects"))).toBe(false);

      const without = await start(dir, { APSO_STORAGE_CONFIG: undefined });
      expect(await failed(without.call("/mcp", caller, "list_projects"))).toBe(false);
      expect(await failed(without.call("/mcp/internal", { ...inHeader, ...inAuthorization }, "list_projects"))).toBe(false);

      for (const [from, calls] of [[service, 3], [without, 2]] as [Service, number][]) {
        // eslint-disable-next-line no-await-in-loop -- one service at a time
        const seen = await projectRequests(from);
        for (const at of ["middleware", "handler"]) expect(seen.filter((item) => item.at === at)).toHaveLength(calls);
        expect(JSON.stringify(seen)).not.toContain(OPERATOR);
      }
      await without.stop();
    });

    test("[500.15] creates a link for an older file version", async () => {
      const [older] = platform.put("report.bin", "old", "new");
      const link = await expectLink(service.call("/mcp", { ...member(), ...SESSION }, LINK_TOOL, { ...REPORT, version: older }));
      expect(platform.links().map((request) => JSON.parse(request.body.toString()).version)).toEqual([older]);
      expect(await fetchLink(link)).toEqual({ status: 200, bytes: Buffer.from("old") });
    });

    test.each([
      ["no user token", {}],
      ["a user token that is not valid", { authorization: "Bearer not.a.token" }],
      ["only the service API key", KEY],
    ] as [string, Record<string, string>][])("[500.17] refuses an operator session without a verified user: %s", (_label, credential) => expectNoUser(service, credential));
  });

  describe("behind the platform gateway", () => {
    let gateway: Service;
    beforeAll(async () => {
      await stopServices();
      gateway = await start(dir, {
        APSO_API_KEY: undefined,
        APSO_SERVICE_TOKEN_JWKS_URL: issuer.url,
        APSO_SERVICE_TOKEN_ISSUER: "https://gateway.example.com",
        APSO_SERVICE_ID: "service-ref",
      });
    });
    beforeEach(prepareLinks);

    test.each(["apikey:5", "user:9"])("[500.7] gives a gateway caller %s no storage tool", async (sub) => {
      gateway.seen.length = 0;
      platform.put("report.bin", BYTES);
      const caller = { ...issuer.gateway(sub), ...SESSION, authorization: "Bearer " + OPERATOR };
      await expectNoStorage(gateway, caller);
      expect(await failed(gateway.call("/mcp/internal", caller, "list_projects"))).toBe(false);
      const handled = await projectRequests(gateway, "handler");
      expect(handled).toHaveLength(1);
      expect(handled[0].headers).not.toHaveProperty("authorization");
      expect(handled[0].headers).not.toHaveProperty("x-apso-operator-token");
    });

    test("[500.17] refuses an operator session without a verified user: only a gateway service token", () =>
      expectNoUser(gateway, issuer.gateway("user:9")));
  });
});

describe("a service with auth.scopes true", () => {
  let service: Service;
  beforeAll(async () => {
    const dir = project(apsorc({ auth: { ...AUTH, scopes: true } }));
    await build(dir);
    service = await start(dir);
  });
  afterAll(stopServices);

  test("[501.7] requires only the OAuth scope", async () => {
    const refused = await service.call("/mcp", user({ scope: "openid" }), "list_files");
    expect([refused.isError, refused.body.status]).toEqual([true, 403]);
    expect(platform.requests).toEqual([]);
    expect(await failed(service.call("/mcp", user({ scope: "openid storage:list" }), "list_files"))).toBe(false);
  });

  const missingScopes: [string, string, string | undefined][] = [
    ["list_files", "no scope claim", undefined],
    ["upload_file", 'the scope "storage:upload"', "storage:upload"],
    ["upload_file", 'the scope "storage:write"', "storage:write"],
    ["delete_file", 'the scope "storage:list"', "storage:list"],
  ];
  test.each(missingScopes)("[501.11] refuses %s for a token with each storage permission and %s", async (name, _label, scope) => {
    platform.put("report.bin", BYTES);
    const { isError, body } = await service.call("/mcp", user({ permissions: ALL, scope }), name, tool(name));
    expect([isError, body.status]).toEqual([true, 403]);
    expect(platform.requests).toEqual([]);
  });

  // The scopes in the table of docs/hosted-storage-upgrade.md.
  test.each([
    ["upload_file", "storage:upload storage:write"],
    ["download_file", "storage:download"],
    ["delete_file", "storage:remove"],
  ])("permits %s with only the scope %s", async (name, scope) => {
    platform.put("report.bin", BYTES);
    expect(await failed(service.call("/mcp", user({ scope }), name, tool(name)))).toBe(false);
  });
});

describe("a service with only storage tools", () => {
  let dir: string;
  let withEntity: string;
  let last: Service | undefined;
  beforeAll(async () => {
    dir = project(apsorc());
    withEntity = project(apsorc({ entities: [MCP_PROJECT] }));
    await build(dir);
    await build(withEntity);
  });
  afterAll(stopServices);

  test("[469.15] needs sign-in", async () => {
    const service = await start(dir);
    last = service;
    expect(await service.listStatus("/mcp")).toBe(401);
    expect(await service.listStatus("/mcp", KEY)).toBe(401);
    expect(new Set(await service.tools("/mcp", user()))).toEqual(new Set(FILE_TOOLS));
    const agent = user({ aud: service.url + "/mcp" });
    expect(await status(service, "/Projects", "GET", agent)).toBe(403);
    expect(await status(service, "/Projects", "GET", user())).toBe(200);
    expect(await service.listStatus("/mcp/internal", { authorization: "Bearer " + OPERATOR })).toBe(401);
  });

  test.each<[string, string, (() => string) | undefined]>([
    ["APSO_STORAGE_CONFIG", "absent", undefined],
    ["APSO_STORAGE_CONFIG", "invalid JSON", () => '{"apiUrl": hidden-value'],
    ["APSO_STORAGE_CONFIG", "an object with no workspaceId", () => config({ workspaceId: undefined })],
    ["APSO_STORAGE_CONFIG", "an object with a blank serviceId", () => config({ serviceId: " " })],
    ["APSO_STORAGE_CONFIG", 'an object with environment "a/b"', () => config({ environment: "a/b" })],
    ["APSO_STORAGE_CONFIG", "the JSON value null", () => "null"],
    ["APSO_STORAGE_CONFIG", "an object with a buckets array", () => config({ buckets: [BUCKET_ID] })],
    ["APSO_STORAGE_CONFIG", 'an object with no bucket "invoices"', () => config({ buckets: { avatars: BUCKET_ID } })],
    ["APSO_STORAGE_CONFIG", 'an object with bucket ID "a/b"', () => config({ buckets: { invoices: "a/b" } })],
    ["APSO_STORAGE_CONFIG", 'an object with apiUrl "not a url"', url("not a url")],
    ["APSO_STORAGE_CONFIG", 'an object with apiUrl "https://example.org/path"', url("https://example.org/path")],
    ["APSO_STORAGE_CONFIG", 'an object with apiUrl "https://example.org/?"', url("https://example.org/?")],
    ["APSO_STORAGE_CONFIG", 'an object with apiUrl "https://example.org/#"', url("https://example.org/#")],
    ["APSO_STORAGE_CONFIG", 'an object with apiUrl " https://example.org"', url(" https://example.org")],
    ["APSO_STORAGE_CONFIG", 'an object with apiUrl "https://user:pass@example.org"', url("https://user:pass@example.org")],
    ["APSO_STORAGE_CONFIG", 'an object with apiUrl "http://example.org"', url("http://example.org")],
    ["APSO_STORAGE_CONFIG", 'an object with apiUrl "https://example.org/.."', url("https://example.org/..")],
    ["APSO_STORAGE_CONFIG", 'an object with apiUrl "https://@example.org"', url("https://@example.org")],
    ["APSO_STORAGE_SIGNING_KEY", "absent", undefined],
    ["APSO_STORAGE_SIGNING_KEY", "not a private key", () => "hidden-value"],
    ["APSO_STORAGE_SIGNING_KEY", "an RSA private key", () => rsaKey],
  ])("[469.12] has no storage tools when %s is %s", async (setting, _state, value) => {
    const bad = value?.();
    const entity = await start(withEntity, { [setting]: bad }, last);
    expect(await status(entity, "/health")).toBe(200);
    const tools = await entity.tools("/mcp", user());
    expect(tools).toContain("list_projects");
    expect(tools.filter((name) => [...FILE_TOOLS, "create_file_link"].includes(name))).toEqual([]);
    expect(platform.requests).toEqual([]);

    const log = await entity.log();
    const lines = log.split("\n").filter((line) => line.includes("APSO_STORAGE_"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(setting);
    if (bad) expect(lines[0]).not.toContain(bad);
    for (const part of ["hidden-value", "example.org", BUCKET_ID, rsaKey.split("\n")[1]]) expect(log).not.toContain(part);


    const plain = await start(dir, { [setting]: bad }, entity);
    expect(await status(plain, "/health")).toBe(200);
    expect(await status(plain, "/mcp", "POST")).toBe(404);
    expect(await status(plain, "/mcp/internal", "POST")).toBe(404);
    last = plain;
  });

  test("[469.23] removes storage from the service", async () => {
    const removed = project(apsorc());
    await generate(removed);
    expect(fs.existsSync(path.join(removed, "src/autogen/guards/storage.ts"))).toBe(true);
    setSchema(removed, apsorc({ storage: undefined }));
    await build(removed);
    expect(fs.existsSync(path.join(removed, "src/autogen/guards/storage.ts"))).toBe(false);
    const service = await start(removed, undefined, last);
    last = service;
    expect(await status(service, "/health")).toBe(200);
    expect(await status(service, "/mcp", "POST")).toBe(404);
    expect(await status(service, "/mcp/internal", "POST")).toBe(404);
  });
});

describe("a service that is generated again or has other sign-in", () => {
  afterEach(stopServices);

  test("[469.9] keeps the storage tools after regeneration", async () => {
    const dir = project(apsorc());
    await generate(dir);
    const first = projectFiles(dir);
    await generate(dir);
    expect(projectFiles(dir)).toEqual(first);
    expect(count(read(dir, "src/config/nest-app.config.ts"), "mountMcp(")).toBe(1);

    compile(dir);
    const service = await start(dir);
    const tools = await service.tools("/mcp", user());
    expect(tools.sort()).toEqual([...FILE_TOOLS].sort());

    await scaffoldApi(dir);
    expect(guards(projectFiles(dir))).toEqual(guards(first));
  });

  test("[469.11] registers no storage tool without a verified user caller", async () => {
    const dir = project(apsorc({ auth: undefined, entities: [MCP_PROJECT] }));
    expect(await build(dir)).toContain("The storage tools need an auth block");
    expect(fs.existsSync(path.join(dir, "src/autogen/guards/storage.ts"))).toBe(false);
    expect(read(dir, "src/autogen/guards/guards.module.ts")).not.toContain("McpStorageProvider");
    const service = await start(dir);
    const tools = await service.tools("/mcp/internal", KEY);
    expect(tools).toContain("list_projects");
    expect(tools.filter((name) => name.includes("_file"))).toEqual([]);
  });

  test("[469.19] needs the grant as an OAuth scope when auth.scopes is true", async () => {
    const dir = project(apsorc({ auth: { ...AUTH, scopes: true } }));
    await build(dir);
    const service = await start(dir);
    expect([...JSON.parse(await metadata(service)).scopes_supported].sort()).toEqual([...ALL].sort());

    const list = (scope?: unknown) => service.call("/mcp", user({ scope }), "list_files");
    for (const scope of [undefined, ["storage:list"]]) {
      // eslint-disable-next-line no-await-in-loop -- one call at a time
      const { isError, body } = await list(scope);
      expect([isError, body.status]).toEqual([true, 403]);
    }
    expect(await failed(list("openid storage:list"))).toBe(false);

    setSchema(dir, apsorc({ auth: { ...AUTH, scopes: false } }));
    await build(dir);
    expect(await metadata(await start(dir, undefined, service))).not.toContain("storage:");
  });
});

describe("file links with other settings", () => {
  beforeEach(prepareLinks);
  afterEach(stopServices);

  test("[500.13] gives no storage tool to a service with two buckets", async () => {
    const dir = project(apsorc({ storage: { buckets: [{ name: "invoices" }, { name: "avatars" }] }, entities: [MCP_PROJECT] }));
    expect(await build(dir)).toContain("need exactly one bucket");
    const service = await start(dir);
    const tools = await service.tools("/mcp", { ...member(), ...SESSION });
    expect(tools).toContain("list_projects");
    expect(tools.filter((name) => [...FILE_TOOLS, LINK_TOOL].includes(name))).toEqual([]);
  });

  describe("with auth.scopes true", () => {
    let service: Service;
    beforeAll(async () => {
      const dir = project(apsorc({ auth: { ...AUTH, scopes: true } }));
      await build(dir);
      service = await start(dir);
      // The afterEach above must not stop this service between the rows.
      services.pop();
    });
    afterAll(() => service?.stop());

    test.each([
      ["permission without scope", ["storage:download"], "openid", false],
      ["scope without permission", undefined, "openid storage:download", true],
      ["permission and scope", ["storage:download"], "openid storage:download", true],
    ] as [string, string[] | undefined, string, boolean][])("[500.16] needs only the download scope: %s", async (_label, permissions, scope, allowed) => {
      platform.put("report.bin", BYTES);
      const result = service.call("/mcp", { ...member({ permissions, scope }), ...SESSION }, LINK_TOOL, REPORT);
      if (allowed) {
        await expectLink(result);
        return;
      }
      await expectRefused(result, 403);
      expect(platform.requests).toEqual([]);
    });
  });
});

const signedIn = (...operations: StorageOperation[]): StoragePolicy => ({ operations, condition: { type: "signed-in" } });
const folder = (claim: string, ...operations: StorageOperation[]): StoragePolicy => ({ operations, condition: { type: "folder", claim } });

const expectPermitted = async (result: Promise<ToolResult>): Promise<any> => {
  const { isError, body, text } = await result;
  if (isError) throw new Error(text);
  return body;
};
/** Expect status 403 and no request to the platform. */
const expectStopped = async (result: Promise<ToolResult>): Promise<string> => {
  const before = platform.requests.length;
  const { isError, body, text } = await result;
  expect([isError, body?.status]).toEqual([true, 403]);
  expect(platform.requests.length).toBe(before);
  return text;
};
const expectBytes = async (result: Promise<ToolResult>) => {
  const body = await expectPermitted(result);
  expect(Buffer.from(body.content, "base64")).toEqual(BYTES);
};

describe("storage policies", () => {
  const policySchema = (policies?: StoragePolicy[], over: Json = {}) => apsorc({ storage: storageWith(policies), ...over });

  // The tests with the same schema use the same project, and one service operates at a time.
  const built = new Map<string, string>();
  let current: { key: string; service: Service } | undefined;
  const serviceFor = async (policies?: StoragePolicy[], over: Json = {}): Promise<Service> => {
    const schema = policySchema(policies, over);
    const key = JSON.stringify(schema);
    if (current?.key === key) return current.service;
    let dir = built.get(key);
    if (!dir) {
      dir = project(schema);
      await build(dir);
      built.set(key, dir);
    }
    const service = await start(dir, undefined, current?.service);
    current = { key, service };
    return service;
  };
  afterAll(stopServices);

  const person = (sub: string, organization?: unknown, claims: Json = {}) => issuer.user({ sub, tenant: "org_1", "org_id": organization, ...claims });
  const userA = () => person("user_a", "org_1");
  const userB = () => person("user_b", "org_1");
  const userC = () => person("user_c", "org_2", { tenant: "org_2" });
  const scoped = (scope: string) => person("user_a", "org_1", { scope });
  const NO_POLICY = "No storage policy of this bucket permits the operation";
  const file = (name: string, tool: string): Json => (tool === "upload_file" ? { name, content: BYTES.toString("base64") } : { name });

  /** Expect list_files to give exactly these files, each with a versionId. */
  const expectFiles = async (result: Promise<ToolResult>, expected: string[]) => {
    const { objects } = await expectPermitted(result);
    expect(objects.map((object: Json) => object.name).sort()).toEqual([...expected].sort());
    for (const object of objects) expect(typeof object.versionId).toBe("string");
  };

  test.each(FILE_TOOLS)("[512.1] refuses %s for a bucket with no policy", async (name) => {
    const service = await serviceFor();
    platform.put("report.bin", BYTES);
    expect(await expectStopped(service.call("/mcp", userA(), name, tool(name)))).toContain(NO_POLICY);
    expect(platform.requests).toEqual([]);
  });

  test("[512.3] permits each file tool with a policy for any signed-in user", async () => {
    const service = await serviceFor([SIGNED_IN]);
    await expectPermitted(service.call("/mcp", userA(), "upload_file", file("report.bin", "upload_file")));
    await expectFiles(service.call("/mcp", userC(), "list_files"), ["report.bin"]);
    await expectBytes(service.call("/mcp", userC(), "download_file", REPORT));
    await expectPermitted(service.call("/mcp", userC(), "delete_file", REPORT));
    expect(platform.files).toEqual([]);
  });

  test("[512.4] refuses an operation that no policy of the bucket names", async () => {
    const service = await serviceFor([signedIn("list", "download")]);
    platform.put("report.bin", BYTES);
    for (const name of ["upload_file", "delete_file"])
      // eslint-disable-next-line no-await-in-loop -- one call at a time
      expect(await expectStopped(service.call("/mcp", userA(), name, file("report.bin", name)))).toContain(NO_POLICY);
    expect(platform.requests).toEqual([]);
    await expectBytes(service.call("/mcp", userA(), "download_file", REPORT));
  });

  const OWN_FOLDER = [folder("sub", "upload", "list", "download", "remove")];
  test('[512.5] permits user A to use its own folder with a folder policy on "sub"', async () => {
    const service = await serviceFor(OWN_FOLDER);
    const name = "user_a/report.bin";
    await expectPermitted(service.call("/mcp", userA(), "upload_file", file(name, "upload_file")));
    await expectFiles(service.call("/mcp", userA(), "list_files"), [name]);
    await expectBytes(service.call("/mcp", userA(), "download_file", { name }));
    await expectPermitted(service.call("/mcp", userA(), "delete_file", { name }));
    expect(platform.files).toEqual([]);
  });

  test.each(["upload_file", "download_file", "delete_file"])("[512.6] refuses user A for a file in the folder of user B: %s", async (name) => {
    const service = await serviceFor(OWN_FOLDER);
    const versions = platform.put("user_b/report.bin", "initial");
    const text = await expectStopped(service.call("/mcp", userA(), name, file("user_b/report.bin", name)));
    for (const part of ["user_a", "user_b"]) expect(text).not.toContain(part);
    expect(platform.requests).toEqual([]);
    expect(platform.files.map((item) => [item.name, item.versions.map((version) => version.id)])).toEqual([["user_b/report.bin", versions]]);
  });

  test.each(["user_a/../user_b/x", "user_a/./x", "../user_a/x", "/x", "/user_a/x", "user_a", "user_ab/x", "USER_A/x"])(
    "[512.7] refuses a file name that is not in the folder of the user: %s",
    async (name) => {
      const service = await serviceFor([folder("sub", "upload", "download", "remove")]);
      for (const toolName of ["upload_file", "download_file", "delete_file"])
        // eslint-disable-next-line no-await-in-loop -- one call at a time
        await expectStopped(service.call("/mcp", userA(), toolName, file(name, toolName)));
      expect(platform.requests).toEqual([]);
    }
  );

  const INVALID_CLAIMS: Array<[string, unknown]> = [
    ["no value", undefined],
    ["the empty text", ""],
    ["the number 7", 7],
    ['the list ["org_1"]', ["org_1"]],
    ['the text "."', "."],
    ['the text ".."', ".."],
    ['the text "a/b"', "a/b"],
    ['the text "a\\b"', "a\\b"],
    ['the text "a%b"', "a%b"],
    ["U+0085", "\u0085"],
    ["a lone surrogate", "\uD800"],
  ];
  test.each(INVALID_CLAIMS)("[512.8] refuses a folder policy call when the claim has no valid value: %s", async (_label, value) => {
    const service = await serviceFor([folder("org_id", "upload", "list")]);
    const caller = person("user_a", value);
    // The name has the claim value as its first folder, so only the check of the value can refuse it.
    await expectStopped(service.call("/mcp", caller, "upload_file", file(`${value}/report.bin`, "upload_file")));
    await expectStopped(service.call("/mcp", caller, "upload_file", file("org_1/report.bin", "upload_file")));
    await expectStopped(service.call("/mcp", caller, "list_files"));
    expect(platform.requests).toEqual([]);
  });

  test("[512.9] limits list_files to the folder of the user", async () => {
    const service = await serviceFor([folder("sub", "list")]);
    for (const name of ["user_a/a.txt", "user_a/sub/e.txt", "user_b/b.txt", "user_ab/c.txt", "x/user_a/d.txt"]) platform.put(name, name);
    await expectFiles(service.call("/mcp", userA(), "list_files"), ["user_a/a.txt", "user_a/sub/e.txt"]);
    await expectFiles(service.call("/mcp", userA(), "list_files", { prefix: "user_a/sub" }), ["user_a/sub/e.txt"]);
    await expectStopped(service.call("/mcp", userA(), "list_files", { prefix: "user_b" }));
    await expectStopped(service.call("/mcp", userA(), "list_files", { prefix: "user_ab" }));
  });

  const SHARED_FOLDER = [folder("org_id", "upload", "list", "download")];
  test("[512.10] shares one folder between two users of one organization", async () => {
    const service = await serviceFor(SHARED_FOLDER);
    const name = "org_1/report.bin";
    await expectPermitted(service.call("/mcp", userA(), "upload_file", file(name, "upload_file")));
    await expectFiles(service.call("/mcp", userB(), "list_files"), [name]);
    await expectBytes(service.call("/mcp", userB(), "download_file", { name }));
  });

  test("[512.11] refuses a user of another organization for the folder of an organization", async () => {
    const service = await serviceFor(SHARED_FOLDER);
    platform.put("org_1/report.bin", BYTES);
    for (const name of ["download_file", "upload_file"])
      // eslint-disable-next-line no-await-in-loop -- one call at a time
      await expectStopped(service.call("/mcp", userC(), name, file("org_1/report.bin", name)));
    expect(platform.requests).toEqual([]);
    await expectFiles(service.call("/mcp", userC(), "list_files"), []);
  });

  const LIST_ONLY = [signedIn("list")];
  const TENANT_CLAIMS: Array<[string, unknown]> = [
    ['the text "org_1"', "org_1"],
    ['the text "a/b"', "a/b"],
    ["the number 7", 7],
    ["no value", undefined],
  ];
  test.each(TENANT_CLAIMS)('[512.12] uses tenant "default" for each tenant claim: %s', async (_label, tenant) => {
    const service = await serviceFor(LIST_ONLY);
    await expectPermitted(service.call("/mcp", person("user_a", "org_1", { tenant }), "list_files"));
    expect(platform.requests.length).toBeGreaterThan(0);
    for (const request of platform.requests) {
      expect(request.url).toContain("/tenants/default/");
      expect(request.claims).toMatchObject({ tenantId: "default" });
    }
  });

  const CLAIM_NAMES: Array<[string, Json]> = [
    ["app_metadata.org_id", { "app_metadata": { "org_id": "org_1" } }],
    ["https://example.com/org_id", { "https://example.com/org_id": "org_1" }],
  ];
  test.each(CLAIM_NAMES)("[512.13] reads the policy claim by the claim name rules of the sign-in provider: %s", async (claim, payload) => {
    const service = await serviceFor([folder(claim, "upload")]);
    await expectPermitted(service.call("/mcp", person("user_a", undefined, payload), "upload_file", file("org_1/report.bin", "upload_file")));
    expect(names()).toEqual(["org_1/report.bin"]);
  });

  test("[512.14] permits a call when one of the policies permits it", async () => {
    const service = await serviceFor([signedIn("list", "download"), folder("sub", "list", "upload")]);
    platform.put("user_a/a.txt", "a");
    platform.put("user_b/b.txt", "b");
    await expectFiles(service.call("/mcp", userA(), "list_files"), ["user_a/a.txt", "user_b/b.txt"]);
    await expectPermitted(service.call("/mcp", userA(), "download_file", { name: "user_b/b.txt" }));
    await expectStopped(service.call("/mcp", userA(), "upload_file", file("user_b/b.txt", "upload_file")));
  });

  test("[512.15] lists files from all permitted folders when two folder policies permit list", async () => {
    const policies = [folder("org_id", "list"), folder("sub", "list")];
    const dir = project(policySchema(policies));
    const warning = "list_files uses the first folder policy with a valid claim";
    for (const { output, error } of [await tryGenerate(dir), await validate(dir)]) {
      expect(error).toBeUndefined();
      expect(count(output, warning)).toBe(0);
    }
    const service = await serviceFor(policies);
    for (const name of ["user_a/a.txt", "org_1/b.txt", "org_2/c.txt"]) platform.put(name, name);
    await expectFiles(service.call("/mcp", userA(), "list_files"), ["org_1/b.txt", "user_a/a.txt"]);
    await expectFiles(service.call("/mcp", person("user_a"), "list_files"), ["user_a/a.txt"]);
  });

  test("[520.1] lists only files from all permitted folders when two folder policies permit list", async () => {
    const service = await serviceFor([folder("org_id", "list"), folder("sub", "list")]);
    for (const name of ["org_1/b.txt", "user_a/a.txt", "user_b/d.txt", "org_2/c.txt", "org_1x/f.txt", "user_ab/e.txt", "root.txt"]) {
      platform.put(name, name);
    }
    await expectFiles(service.call("/mcp", userA(), "list_files"), ["org_1/b.txt", "user_a/a.txt"]);
    await expectFiles(service.call("/mcp", userB(), "list_files"), ["org_1/b.txt", "user_b/d.txt"]);
  });

  test("[520.2] refuses list_files when no folder policy claim is valid", async () => {
    const service = await serviceFor([folder("org_id", "list"), folder("alt_id", "list")]);
    for (const name of ["org_1/b.txt", "user_a/a.txt"]) platform.put(name, name);
    const text = await expectStopped(service.call("/mcp", person("user_a", "a/b"), "list_files"));
    expect(text).toContain("No folder policy of this bucket permits this call");
    expect(platform.requests).toEqual([]);
  });

  test("[520.3] refuses list_files when the caller prefix is outside all permitted folders", async () => {
    const service = await serviceFor([folder("org_id", "list"), folder("sub", "list")]);
    for (const name of ["org_1/b.txt", "user_a/a.txt", "org_2/c.txt", "org_1x/f.txt", "user_ab/e.txt"]) platform.put(name, name);
    for (const prefix of ["org_2", "org_1x", "user_ab"]) {
      // eslint-disable-next-line no-await-in-loop -- one call at a time
      const text = await expectStopped(service.call("/mcp", userA(), "list_files", { prefix }));
      expect(text).toContain("prefix must be in one of the folders");
      expect(platform.requests).toEqual([]);
    }
  });

  test("[520.4] lists only the valid folder when one of two folder policy claims is absent", async () => {
    for (const name of ["org_1/b.txt", "user_a/a.txt", "org_2/c.txt"]) platform.put(name, name);
    const cases: [string, unknown, string][] = [
      ["sub", undefined, "user_a/a.txt"],
      ["alt_id", "org_1", "org_1/b.txt"],
    ];
    for (const [secondClaim, orgId, expected] of cases) {
      // eslint-disable-next-line no-await-in-loop -- one service operates at a time
      const service = await serviceFor([folder("org_id", "list"), folder(secondClaim, "list")]);
      // eslint-disable-next-line no-await-in-loop -- one call at a time
      await expectFiles(service.call("/mcp", person("user_a", orgId), "list_files"), [expected]);
    }
  });

  test("[520.6] lists all bucket files when a signed-in policy also permits list", async () => {
    const service = await serviceFor([folder("org_id", "list"), folder("sub", "list"), signedIn("list")]);
    const seeded = ["org_1/b.txt", "user_a/a.txt", "org_2/c.txt", "root.txt"];
    for (const name of seeded) platform.put(name, name);
    await expectFiles(service.call("/mcp", userA(), "list_files"), seeded);
  });

  test("[520.8] applies caller filter locally without sending it to the platform for multiple folders", async () => {
    const service = await serviceFor([folder("org_id", "list"), folder("sub", "list")]);
    for (const name of ["org_1/secret.txt", "user_a/other.txt", "org_2/secret.txt"]) platform.put(name, name);
    await expectFiles(service.call("/mcp", userA(), "list_files", { filter: "secret" }), ["org_1/secret.txt"]);
    const listRequests = platform.requests.filter((request) => new URL(request.url, platform.url).pathname.endsWith("/objects") && request.method === "GET");
    expect(listRequests.length).toBeGreaterThan(0);
    for (const request of listRequests) {
      expect(new URL(request.url, platform.url).searchParams.has("filter")).toBe(false);
    }
  });

  test("[520.10] lists only files inside a permitted caller prefix when two folder policies permit list", async () => {
    const service = await serviceFor([folder("org_id", "list"), folder("sub", "list")]);
    for (const name of ["org_1/b.txt", "org_1/sub/g.txt", "org_1x/f.txt", "user_a/a.txt"]) platform.put(name, name);
    await expectFiles(service.call("/mcp", userA(), "list_files", { prefix: "org_1" }), ["org_1/b.txt", "org_1/sub/g.txt"]);
    await expectFiles(service.call("/mcp", userA(), "list_files", { prefix: "org_1/sub" }), ["org_1/sub/g.txt"]);
  });

  test("[520.11] keeps single-folder list_files using prefix when one folder policy permits list", async () => {
    const service = await serviceFor([folder("sub", "list")]);
    for (const name of ["user_a/a.txt", "user_ab/b.txt", "org_1/c.txt"]) platform.put(name, name);
    await expectFiles(service.call("/mcp", userA(), "list_files"), ["user_a/a.txt"]);
    const listRequests = platform.requests.filter((request) => new URL(request.url, platform.url).pathname.endsWith("/objects") && request.method === "GET");
    expect(listRequests).toHaveLength(1);
    expect(new URL(listRequests[0].url, platform.url).searchParams.get("filter")).toBe("user_a/");
  });

  test("[512.16] requires the OAuth scope and the policy when auth.scopes is true", async () => {
    const service = await serviceFor(LIST_ONLY, { auth: { ...AUTH, scopes: true } });
    await expectStopped(service.call("/mcp", scoped("openid"), "list_files"));
    expect(await expectStopped(service.call("/mcp", scoped("openid storage:download"), "download_file", REPORT))).toContain(NO_POLICY);
    expect(platform.requests).toEqual([]);
    await expectPermitted(service.call("/mcp", scoped("openid storage:list"), "list_files"));
  });

  test("[512.17] keeps create_file_link available to an operator", async () => {
    const service = await serviceFor();
    platform.put("report.bin", BYTES);
    prepareLinks();
    await expectLink(service.call("/mcp", { ...userA(), ...SESSION }, LINK_TOOL, REPORT));
    expect(platform.links()).toHaveLength(1);
    expect(platform.links()[0].url).toContain("/tenants/default/");
    await expectRefused(service.call("/mcp", userA(), LINK_TOOL, REPORT), 401);
  });

  test("[512.18] returns 401 for a request with no token", async () => {
    const service = await serviceFor(LIST_ONLY);
    expect(await service.callStatus("/mcp", {}, "list_files")).toBe(401);
    expect(platform.requests).toEqual([]);
  });

  test.each(FILE_TOOLS)("[512.19] refuses a file tool call from a service API key: %s", async (name) => {
    const service = await serviceFor([SIGNED_IN]);
    platform.put("report.bin", BYTES);
    await expectStopped(service.call("/mcp/internal", KEY, name, tool(name)));
    expect(platform.requests).toEqual([]);
  });

  test("[512.21] proves the storage rules with the access suite", async () => {
    const schema = policySchema([signedIn("download"), folder("sub", "upload", "list")]);
    const dir = project(schema);
    await build(dir);
    const { entities, relationshipMap } = parseApsorcV2(schema as any);
    const stub = await startStorageStub("invoices");
    const accessIssuer = await startAccessIssuer(resolveJwtAuth(AUTH as any));
    /** The result of each storage rule, as apso test access reports it. */
    const results = async (previous?: Service) => {
      const service = await start(dir, { ...accessIssuer.env, ...stub.env }, previous);
      const report = createReport("typescript", () => null);
      await runAccessCases({
        base: service.url,
        model: buildModel(entities, relationshipMap, "typescript"),
        t: report.checker("typescript"),
        key: KEY,
        user: accessIssuer.user,
        mcp: (headers) => connectMcp(service.url, headers),
        storage: { policies: schema.storage.buckets[0].policies, stub },
      });
      expect(report.problems()).toEqual([]);
      const rows = Object.fromEntries(report.rows((rule) => rule.group === "Storage").map((row) => [row.id, row.result]));
      return { service, rows };
    };
    try {
      const { service, rows } = await results(current?.service);
      current = { key: "access suite", service };
      expect(rows).toEqual({ R36: "pass", R37: "pass", R38: "pass" });

      const guard = path.join(dir, "src/autogen/guards/storage.ts");
      const source = fs.readFileSync(guard, "utf8");
      const without = source.replace("      access: (request) => storageAccess(request, multiPrefix),\n", "");
      expect(without).not.toBe(source);
      fs.writeFileSync(guard, without);
      compile(dir);
      const open = await results(service);
      expect(open.rows).toMatchObject({ R36: "FAIL", R38: "FAIL" });
    } finally {
      stub.close();
      accessIssuer.close();
    }
  });

  test("[512.23] permits the folder of each folder policy that names the operation", async () => {
    const service = await serviceFor([folder("org_id", "upload", "download"), folder("sub", "upload", "download")]);
    for (const name of ["org_1/report.bin", "user_a/report.bin"])
      // eslint-disable-next-line no-await-in-loop -- one call at a time
      await expectPermitted(service.call("/mcp", userA(), "upload_file", file(name, "upload_file")));
    await expectStopped(service.call("/mcp", userA(), "upload_file", file("org_2/report.bin", "upload_file")));
    expect(names().sort()).toEqual(["org_1/report.bin", "user_a/report.bin"]);
  });
});

describe("scaffold_api", () => {
  let dir: string;
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("[469.22] generates the storage tools in a new project", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-storage-mcp-"));
    writeProject(dir, apsorc());
    await scaffoldApi(dir);
    const { dependencies } = JSON.parse(read(dir, "package.json"));
    expect(dependencies["@apso/mcp"]).toBe("^0.8.1");
    expect(dependencies.jose).toBeDefined();
    expect(count(read(dir, "src/config/nest-app.config.ts"), "mountMcp(")).toBe(1);

    fs.rmSync(dir, { recursive: true });
    writeProject(dir, apsorc({ auth: undefined }));
    expect(await scaffoldApi(dir)).toContain("The storage tools need an auth block");
    expect(read(dir, "src/config/nest-app.config.ts")).toBe(BOOTSTRAP);
  });
});
