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

// apsoai/cli#469, #500 and #501: the storage tools of a generated TypeScript service, over hosted MCP.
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
/** A user of tenant "org_1" with each storage permission. The tenant has the bucket in the tests of #500. */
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
/** The bucket is of tenant "org_1", and the platform authorizes the operator session. */
const prepareLinks = () => {
  platform.own("org_1");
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

  test("[469.8] deletes only the selected version", async () => {
    const [older, current] = platform.put("report.bin", "old", "new");
    expect(await failed(service.call("/mcp", user(), "delete_file", { name: "report.bin", version: older }))).toBe(false);
    expect(platform.files.map((file) => file.versions.map((version) => version.id))).toEqual([[current]]);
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

  describe("file links", () => {
    beforeEach(prepareLinks);

    test("[500.1] creates and fetches a link for a file of the tenant of the user", async () => {
      expect(await failed(service.call("/mcp", member(), "upload_file", tool("upload_file")))).toBe(false);
      platform.requests.length = 0;
      const link = await expectLink(service.call("/mcp", { ...member(), ...SESSION }, LINK_TOOL, REPORT));

      const sent = platform.links();
      expect(sent).toHaveLength(1);
      expect(sent[0].headers.authorization).toBe("Bearer " + OPERATOR);
      expect(sent[0].url).toContain("/tenants/org_1/");
      const [list] = platform.requests;
      expect([list.method, new URL(list.url, platform.url).pathname.endsWith("/objects")]).toEqual(["GET", true]);
      expect(list.claims).toMatchObject({ tenantId: "org_1", sub: "user_1" });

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

    test("[500.5] refuses a link for a file of a different tenant", async () => {
      platform.put("report.bin", BYTES);
      const other = { ...user({ tenant: "t2", permissions: ALL }), ...SESSION };
      await expectRefused(service.call("/mcp", other, LINK_TOOL, REPORT), 404);
      const onlyT2 = () => {
        expect(platform.requests.length).toBeGreaterThan(0);
        for (const request of platform.requests) {
          expect(request.url).toContain("/tenants/t2/");
          expect(request.claims).toMatchObject({ tenantId: "t2" });
        }
      };
      onlyT2();
      expect(platform.links()).toEqual([]);

      platform.requests.length = 0;
      await expectRefused(service.call("/mcp", other, LINK_TOOL, { ...REPORT, tenant: "org_1" }), 404);
      onlyT2();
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

    test("[500.8] refuses each storage tool for a user token with no tenant claim", async () => {
      const caller = { ...member({ tenant: undefined }), ...SESSION };
      for (const name of [...FILE_TOOLS, LINK_TOOL]) {
        // eslint-disable-next-line no-await-in-loop -- one call at a time
        await expectRefused(service.call("/mcp", caller, name, tool(name)), 403);
      }
      expect(platform.requests).toEqual([]);
    });

    test.each([
      ["no permissions claim", undefined],
      ["each storage permission except storage:download", ALL.filter((permission) => permission !== "storage:download")],
    ] as [string, string[] | undefined][])("[500.9] creates a link for a user without the download permission: %s", async (_label, permissions) => {
      platform.put("report.bin", BYTES);
      await expectLink(service.call("/mcp", { ...member({ permissions }), ...SESSION }, LINK_TOOL, REPORT));
      const sent = platform.links();
      expect(sent.map((request) => request.headers.authorization)).toEqual(["Bearer " + OPERATOR]);
      expect(sent[0].url).toContain("/tenants/org_1/");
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

describe("scaffold_api", () => {
  let dir: string;
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("[469.22] generates the storage tools in a new project", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-storage-mcp-"));
    writeProject(dir, apsorc());
    await scaffoldApi(dir);
    const { dependencies } = JSON.parse(read(dir, "package.json"));
    expect(dependencies["@apso/mcp"]).toBe("^0.7.0");
    expect(dependencies.jose).toBeDefined();
    expect(count(read(dir, "src/config/nest-app.config.ts"), "mountMcp(")).toBe(1);

    fs.rmSync(dir, { recursive: true });
    writeProject(dir, apsorc({ auth: undefined }));
    expect(await scaffoldApi(dir)).toContain("The storage tools need an auth block");
    expect(read(dir, "src/config/nest-app.config.ts")).toBe(BOOTSTRAP);
  });
});
