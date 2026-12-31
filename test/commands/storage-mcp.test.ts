import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from "@jest/globals";
import { spawn } from "child_process";
import { createHash } from "crypto";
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
  LINK,
  PROJECT,
  Platform,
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
  writeProject,
} from "../helpers/storage-mcp";

// apsoai/cli#469 and #501: the storage tools of a generated TypeScript service, over hosted MCP.
jest.setTimeout(180_000);

const OPERATOR = "operator-session-fixture";
const KEY = { "x-api-key": API_KEY };
const KEY_ID = createHash("sha256").update(API_KEY).digest("hex").slice(0, 8);
const BYTES = Buffer.from([0x00, 0xff, 0x10]);
const operator = { ...KEY, authorization: "Bearer " + OPERATOR };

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
const status = async (service: Service, address: string, method = "GET", headers: Record<string, string> = {}) => {
  const response = await fetch(service.url + address, { method, headers });
  return response.status;
};
/** The tools/call result is an error. */
const failed = async (result: Promise<ToolResult>) => {
  const { isError } = await result;
  return isError;
};
/** The link in the result of create_file_link. */
const linkOf = async (result: Promise<ToolResult>) => {
  const { body } = await result;
  return body?.url;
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

  test("[469.4] refuses another tenant and ignores a scope in the arguments", async () => {
    platform.put("private.txt", "private");
    const other = user({ tenant: "t2" });
    for (const name of ["download_file", "delete_file"]) {
      // eslint-disable-next-line no-await-in-loop -- one call at a time
      const { isError, body } = await service.call("/mcp", other, name, { name: "private.txt" });
      expect([isError, body.status ?? body.error]).toEqual([true, 404]);
    }
    expect(platform.requests.length).toBeGreaterThanOrEqual(2);
    const onlyT2 = () => {
      for (const request of platform.requests) {
        expect(request.url).toContain(`/workspaces/10/services/20/environments/staging/tenants/t2/storage/buckets/${BUCKET_ID}/`);
        expect(request.claims).toMatchObject({ tenantId: "t2", serviceId: "20", environmentId: "staging" });
      }
    };
    onlyT2();
    expect(names()).toEqual(["private.txt"]);

    platform.requests.length = 0;
    const scope = { tenant: "default", workspace: "11", service: "21", environment: "production", bucket: "other" };
    const { isError } = await service.call("/mcp", other, "download_file", { name: "private.txt", ...scope });
    expect(isError).toBe(true);
    await service.call("/mcp", other, "list_files", scope);
    expect(platform.requests.length).toBe(2);
    onlyT2();
  });

  test("[469.5] creates no link when the platform refuses the operator", async () => {
    platform.put("report.bin", BYTES);
    expect(await service.tools("/mcp", user())).not.toContain("create_file_link");
    expect(await failed(service.call("/mcp", user(), "create_file_link", { name: "report.bin" }))).toBe(true);
    expect(platform.links()).toEqual([]);

    for (const refused of [401, 403]) {
      platform.operators.set(OPERATOR, refused);
      // eslint-disable-next-line no-await-in-loop -- one call at a time
      const result = await service.call("/mcp/internal", operator, "create_file_link", { name: "report.bin" });
      expect([result.isError, result.body.status]).toEqual([true, refused]);
      expect(result.text).not.toContain("http");
    }
    expect(platform.links()).toHaveLength(2);

    const alone = await service.call("/mcp/internal", KEY, "create_file_link", { name: "report.bin" });
    expect([alone.isError, alone.body.status]).toEqual([true, 401]);
    expect(platform.links()).toHaveLength(2);
  });

  test("[469.6] creates a link after platform authorization", async () => {
    const [older] = platform.put("report.bin", "old", "new");
    platform.operators.set(OPERATOR, 200);
    const result = await service.call("/mcp/internal", operator, "create_file_link", { name: "report.bin", version: older });
    expect(result.isError).toBe(false);
    expect(result.body.url).toBe(LINK);
    const links = platform.links();
    expect(links).toHaveLength(1);
    expect(links[0].headers.authorization).toBe("Bearer " + OPERATOR);
    expect(JSON.parse(links[0].body.toString()).version).toBe(older);
    expect(platform.requests[0].claims).toMatchObject({ tenantId: "default", sub: "service:" + KEY_ID });
  });

  test("[469.7] keeps the operator session out of the code, the configuration and the log", async () => {
    platform.put("report.bin", BYTES);
    platform.operators.set(OPERATOR, 200);
    expect(await failed(service.call("/mcp", user(), "list_files"))).toBe(false);
    expect(await linkOf(service.call("/mcp/internal", operator, "create_file_link", { name: "report.bin" }))).toBe(LINK);

    const log = await service.log();
    // The request log is on, so the checks below examine a log with requests.
    expect(read(dir, "src/main.ts")).toContain("useApsoLogging(app)");
    expect(log).toContain("/mcp/internal");
    for (const [file, text] of Object.entries(projectFiles(dir))) if (text.includes(OPERATOR)) throw new Error(file);
    expect(Object.values(service.env).join("\n")).not.toContain(OPERATOR);
    const tokens = platform.requests.flatMap((request) => request.token ?? []);
    expect(tokens.length).toBeGreaterThan(0);
    for (const secret of [OPERATOR, LINK, API_KEY, platform.signingKey.split("\n")[1], ...tokens]) expect(log).not.toContain(secret);

    const second = await service.call("/mcp/internal", KEY, "create_file_link", { name: "report.bin" });
    expect([second.isError, second.body.status]).toEqual([true, 401]);
    platform.operators.delete(OPERATOR);
    const revoked = await service.call("/mcp/internal", operator, "create_file_link", { name: "report.bin" });
    expect(revoked.isError).toBe(true);
    expect(revoked.text).not.toContain(LINK);
  });

  test("[469.8] deletes only the selected version", async () => {
    const [older, current] = platform.put("report.bin", "old", "new");
    expect(await failed(service.call("/mcp", user(), "delete_file", { name: "report.bin", version: older }))).toBe(false);
    expect(platform.files.map((file) => file.versions.map((version) => version.id))).toEqual([[current]]);
  });

  test("[469.14] refuses file access with only the service API key", async () => {
    platform.put("report.bin", BYTES);
    for (const name of FILE_TOOLS) {
      // eslint-disable-next-line no-await-in-loop -- one call at a time
      const { isError, body } = await service.call("/mcp/internal", KEY, name, tool(name));
      expect([name, isError, body.status]).toEqual([name, true, 403]);
    }
    expect(platform.requests).toEqual([]);

    platform.operators.set(OPERATOR, 200);
    const withSession = await service.call("/mcp/internal", operator, "download_file", { name: "report.bin" });
    expect([withSession.isError, withSession.body.status]).toEqual([true, 403]);

    for (const order of [["create_file_link", "download_file"], ["download_file", "create_file_link"]]) {
      // eslint-disable-next-line no-await-in-loop -- one batch at a time
      const results = await service.batch("/mcp/internal", operator, order.map((name) => [name, { name: "report.bin" }]));
      const result = Object.fromEntries(order.map((name, index) => [name, results[index]]));
      expect(result.create_file_link.body.url).toBe(LINK);
      expect([result.download_file.isError, result.download_file.body.status]).toEqual([true, 403]);
    }
    expect(platform.requests.filter((request) => request.url.endsWith("/download"))).toEqual([]);
  });

  test.each<[string, Json, string | undefined]>([
    ["the number 7 as tenant claim", { tenant: 7 }, "/tenants/7/"],
    ["no tenant claim", { tenant: undefined }, undefined],
    ["an empty tenant claim", { tenant: "" }, undefined],
    ['tenant claim ".."', { tenant: ".." }, undefined],
    ['tenant claim "a/b"', { tenant: "a/b" }, undefined],
    ["a tenant claim of 129 letters", { tenant: "a".repeat(129) }, undefined],
  ])("[469.20] sends only a valid tenant to the platform: %s", async (_label, claims, part) => {
    const { isError, body } = await service.call("/mcp", user(claims), "list_files");
    if (part) {
      expect(platform.requests.map((request) => request.url.includes(part))).toEqual([true]);
      return;
    }
    expect([isError, body.status]).toEqual([true, 403]);
    expect(platform.requests).toEqual([]);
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

  test.each(FILE_TOOLS)("[501.4] refuses %s for a user token that has no tenant", async (name) => {
    platform.put("report.bin", BYTES);
    const { isError, body } = await service.call("/mcp", user({ tenant: undefined }), name, tool(name));
    expect([isError, body.status]).toEqual([true, 403]);
    expect(platform.requests).toEqual([]);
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

  /** The recorded requests of GET /Projects. */
  const projectRequests = async (from: Service, at: string) => {
    await from.settle();
    return from.seen.filter((item) => item.at === at && item.method === "GET" && item.url.startsWith("/Projects"));
  };

  test("[469.24] keeps the operator session out of entity tool requests", async () => {
    platform.put("report.bin", BYTES);
    platform.operators.set(OPERATOR, 200);
    expect(await failed(service.call("/mcp/internal", operator, "list_projects"))).toBe(false);
    const [list, link] = await service.batch("/mcp/internal", operator, [["list_projects", {}], ["create_file_link", { name: "report.bin" }]]);
    expect(list.isError).toBe(false);
    expect(link.body.url).toBe(LINK);
    const handled = await projectRequests(service, "handler");
    expect(handled).toHaveLength(2);
    expect(JSON.stringify(handled)).not.toContain(OPERATOR);
    expect(await failed(service.call("/mcp", user(), "list_projects"))).toBe(false);

    const without = await start(dir, { APSO_STORAGE_CONFIG: undefined });
    expect(await failed(without.call("/mcp/internal", operator, "list_projects"))).toBe(false);
    const seen = await projectRequests(without, "middleware");
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen)).not.toContain(OPERATOR);
    await without.stop();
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

    test.each([
      ["apikey:5", "service:5"],
      ["user:9", "service:user:9"],
    ])("[469.27] applies the internal rules to a gateway caller %s", async (sub, tokenSub) => {
      gateway.seen.length = 0;
      platform.put("report.bin", BYTES);
      platform.operators.set(OPERATOR, 200);
      const caller = { ...issuer.gateway(sub), authorization: "Bearer " + OPERATOR };
      expect(await linkOf(gateway.call("/mcp/internal", caller, "create_file_link", { name: "report.bin" }))).toBe(LINK);
      expect(platform.requests[0].claims).toMatchObject({ tenantId: "default", sub: tokenSub });
      const download = await gateway.call("/mcp/internal", caller, "download_file", { name: "report.bin" });
      expect([download.isError, download.body.status]).toEqual([true, 403]);
      expect(await failed(gateway.call("/mcp/internal", caller, "list_projects"))).toBe(false);
      const handled = await projectRequests(gateway, "handler");
      expect(handled).toHaveLength(1);
      expect(handled[0].headers).not.toHaveProperty("authorization");
    });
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

    platform.put("report.bin", BYTES);
    platform.operators.set(OPERATOR, 200);
    expect(await linkOf(service.call("/mcp/internal", operator, "create_file_link", { name: "report.bin" }))).toBe(LINK);

    setSchema(dir, apsorc({ auth: { ...AUTH, scopes: false } }));
    await build(dir);
    expect(await metadata(await start(dir, undefined, service))).not.toContain("storage:");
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
    expect(dependencies["@apso/mcp"]).toBe("0.6.0");
    expect(dependencies.jose).toBeDefined();
    expect(count(read(dir, "src/config/nest-app.config.ts"), "mountMcp(")).toBe(1);

    fs.rmSync(dir, { recursive: true });
    writeProject(dir, apsorc({ auth: undefined }));
    expect(await scaffoldApi(dir)).toContain("The storage tools need an auth block");
    expect(read(dir, "src/config/nest-app.config.ts")).toBe(BOOTSTRAP);
  });
});
