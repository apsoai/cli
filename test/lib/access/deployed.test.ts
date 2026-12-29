import { afterEach, describe, expect, it } from "@jest/globals";
import { execFile } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import {
  GATEWAY_RULES,
  accessTest,
  preflightRefusesApiKey,
  redactSecrets,
} from "../../../src/lib/access";
import { RULES } from "../../../src/lib/access/report";
import { parseApsorcV2 } from "../../../src/lib/apsorc-parser";

const VALID_KEY = "sk_live_target_service_secret_12345";
const OTHER_KEY = "sk_live_other_service_secret_67890";
const USER_TOKEN = "eyJ_valid_user_token_secret_abcde";
const OTHER_SVC_TOKEN = "eyJ_other_service_token_secret_fghij";

const SCHEMA = {
  version: 2,
  rootFolder: "src",
  apiType: "rest",
  entities: [
    { name: "Organization", fields: [{ name: "name", type: "text" }] },
    {
      name: "Project",
      scopeBy: "organizationId",
      fields: [{ name: "title", type: "text" }],
    },
  ],
  relationships: [
    { from: "Organization", to: "Project", type: "OneToMany" },
  ],
};

interface MockGatewayOptions {
  rejectValidKey?: boolean;
  acceptOtherKey?: boolean;
  acceptOtherServiceToken?: boolean;
  acceptForgedToken?: boolean;
  keepForgedHeaderWithValidKey?: boolean;
  blockNoKeyAtGateway?: boolean;
  corsAllowHeaders?: string;
  corsStatus?: number;
  exposeKeyTable?: boolean;
  echoApiKeyInBody?: boolean;
  exposeOpenApi?: boolean;
  acceptUserToken?: boolean;
}

interface MockGateway {
  url: string;
  requests: { method: string; path: string }[];
  createdIds: string[];
  remainingIds(): string[];
  close(): Promise<void>;
}

const NESTJSX_PARAMS = new Set([
  "fields",
  "filter",
  "filter[]",
  "or",
  "join",
  "sort",
  "s",
  "per_page",
  "page",
  "cache",
]);

async function startMockGateway(
  opts: MockGatewayOptions = {}
): Promise<MockGateway> {
  const requests: { method: string; path: string }[] = [];
  const store = new Map<string, Record<string, any>>();
  const createdIds: string[] = [];
  let nextId = 1;

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsed.pathname;
    const method = (req.method ?? "GET").toUpperCase();
    requests.push({ method, path: pathname });

    const reqId = req.headers["x-request-id"];
    if (typeof reqId === "string") res.setHeader("x-request-id", reqId);

    const apiKey = req.headers["x-api-key"] as string | undefined;
    const svcToken = req.headers["x-apso-service-token"] as string | undefined;
    const authHeader = req.headers.authorization as string | undefined;

    const send = (status: number, body?: unknown, extraHeaders: Record<string, string> = {}) => {
      const payload =
        opts.echoApiKeyInBody && apiKey
          ? { ...(typeof body === "object" && body !== null ? body : { body }), leaked: apiKey }
          : body;
      res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
      res.end(payload === undefined ? "" : JSON.stringify(payload));
    };

    // CORS preflight (R19)
    if (method === "OPTIONS") {
      const allowHeaders =
        opts.corsAllowHeaders ??
        "Content-Type, Authorization, X-Requested-With, Accept, Origin, x-request-id";
      res.writeHead(opts.corsStatus ?? 204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,PATCH,PUT,DELETE,OPTIONS",
        "access-control-allow-headers": allowHeaders,
      });
      res.end();
      return;
    }

    // Read JSON body
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const body = rawBody ? JSON.parse(rawBody) : undefined;

    // Platform gateway layer
    let authenticatedAsService = false;
    if (apiKey !== undefined) {
      if (apiKey === VALID_KEY && !opts.rejectValidKey) {
        if (opts.keepForgedHeaderWithValidKey && svcToken) {
          send(401, { message: "Invalid x-apso-service-token" });
          return;
        }
        authenticatedAsService = true;
      } else if (apiKey === OTHER_KEY && opts.acceptOtherKey) {
        authenticatedAsService = true;
      } else {
        // AWS API Gateway authorizer denies invalid or foreign-service keys with 403.
        send(403, { message: "Forbidden" });
        return;
      }
    } else if (opts.blockNoKeyAtGateway && pathname !== "/health") {
      send(403, { message: "Forbidden" });
      return;
    } else if (svcToken !== undefined) {
      if (opts.acceptForgedToken) {
        authenticatedAsService = true;
      } else if (
        opts.acceptOtherServiceToken &&
        svcToken === OTHER_SVC_TOKEN
      ) {
        authenticatedAsService = true;
      } else {
        // Gateway overwrites caller x-apso-service-token with empty; service sees no credential.
        send(401, { message: "No credential on the request." });
        return;
      }
    }

    // Public health check
    if (method === "GET" && pathname === "/health") {
      send(200, { status: "ok" });
      return;
    }

    // User bearer token (when no x-api-key was sent)
    let authenticatedAsUser = false;
    if (!authenticatedAsService && authHeader) {
      if (opts.acceptUserToken && authHeader === `Bearer ${USER_TOKEN}`) {
        authenticatedAsUser = true;
      } else {
        send(401, { message: "Invalid bearer token" });
        return;
      }
    }

    if (!authenticatedAsService && !authenticatedAsUser) {
      send(401, { message: "No credential on the request." });
      return;
    }

    // Optional OpenAPI discovery route
    if (opts.exposeOpenApi && method === "GET" && pathname === "/api-json") {
      send(200, {
        openapi: "3.0.0",
        paths: {
          "/health": { get: {} },
          "/Organizations": { get: {}, post: {} },
          "/Organizations/{id}": { get: {}, delete: {} },
        },
      });
      return;
    }

    // Misconfigured exposed key table route (R20 failure simulation)
    if (opts.exposeKeyTable && method === "GET" && pathname === "/api_keys") {
      send(200, [{ id: "k1", key: "secret" }]);
      return;
    }

    // Entity routes: /Organizations and /Projects
    const entityMatch = /^\/(Organizations|Projects)(?:\/([^/]+))?$/.exec(pathname);
    if (!entityMatch) {
      send(404, { message: "Not Found" });
      return;
    }

    const [, entityRoute, rowId] = entityMatch;

    // NestJSX refusal (R7)
    if (req.headers["x-crud-dialect"] === "nestjsx") {
      send(400, { message: "PostgREST only: dialect 'nestjsx' is refused." });
      return;
    }
    for (const param of parsed.searchParams.keys()) {
      const normalized = param.endsWith("[]") ? param.slice(0, -2) : param;
      if (NESTJSX_PARAMS.has(param) || NESTJSX_PARAMS.has(normalized)) {
        send(400, {
          message: `PostgREST only: parameter '${normalized}' is not allowed.`,
        });
        return;
      }
    }

    if (method === "GET" && !rowId) {
      const rows = [...store.entries()]
        .filter(([k]) => k.startsWith(`${entityRoute}:`))
        .map(([, v]) => v);
      const range =
        rows.length > 0 ? `0-${rows.length - 1}/${rows.length}` : "*/0";
      send(200, rows, { "content-range": range });
      return;
    }

    if (method === "POST" && !rowId) {
      const id = String(nextId++);
      const record = { id, ...body };
      store.set(`${entityRoute}:${id}`, record);
      createdIds.push(`${entityRoute}:${id}`);
      send(201, record);
      return;
    }

    if (method === "DELETE" && rowId) {
      const key = `${entityRoute}:${rowId}`;
      if (!store.has(key)) {
        send(404, { message: "Not Found" });
        return;
      }
      store.delete(key);
      send(204);
      return;
    }

    send(404, { message: "Not Found" });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    createdIds,
    remainingIds: () => [...store.keys()],
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("deployed access rules suite (R15 to R20)", () => {
  const servers: { close: () => Promise<void> }[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      // eslint-disable-next-line no-await-in-loop
      await srv.close();
    }
  });

  it("marks R15 to R20 as enforced in rules.json for all languages", () => {
    for (const id of GATEWAY_RULES) {
      const rule = RULES.find((r) => r.id === id);
      expect(rule).toBeDefined();
      expect(rule!.status).toEqual({
        typescript: "enforced",
        python: "enforced",
        go: "enforced",
      });
    }
  });

  it("preflightRefusesApiKey checks status and Access-Control-Allow-Headers", () => {
    expect(preflightRefusesApiKey({ status: 403, text: "" })).toBe(true);
    expect(
      preflightRefusesApiKey({
        status: 204,
        text: "",
        headers: { "access-control-allow-headers": "content-type, authorization" },
      })
    ).toBe(true);
    expect(
      preflightRefusesApiKey({
        status: 204,
        text: "",
        headers: { "access-control-allow-headers": "Content-Type, X-API-Key" },
      })
    ).toBe(false);
    expect(
      preflightRefusesApiKey({
        status: 204,
        text: "",
        headers: { "access-control-allow-headers": "*" },
      })
    ).toBe(false);
    expect(preflightRefusesApiKey({ status: 0, text: "network error" })).toBe(
      false
    );
  });

  it("passes all gateway rules with a schema, seeds two test tenants, and deletes all created rows", async () => {
    const gateway = await startMockGateway({ acceptUserToken: true });
    servers.push(gateway);
    const { entities, relationshipMap } = parseApsorcV2(SCHEMA as any);

    const result = await accessTest(process.cwd(), entities, relationshipMap, {
      language: "typescript",
      deployed: {
        url: gateway.url,
        apiKey: VALID_KEY,
        otherServiceApiKey: OTHER_KEY,
        userToken: USER_TOKEN,
      },
    });

    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
    for (const id of GATEWAY_RULES) {
      const line = result.lines.find((l) => l.id === id);
      expect(line?.result).toBe("pass");
      expect(line!.cases).toBeGreaterThan(0);
    }
    expect(result.lines).toHaveLength(RULES.length);
    // Two tenants x 2 entities = 4 created rows, all deleted by cleanup.
    expect(gateway.createdIds).toHaveLength(4);
    expect(gateway.remainingIds()).toEqual([]);

    // No secret appears anywhere in JSON output.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(VALID_KEY);
    expect(serialized).not.toContain(OTHER_KEY);
    expect(serialized).not.toContain(USER_TOKEN);
  });

  it("discovers a protected route via OpenAPI when no .apsorc entities are provided", async () => {
    const gateway = await startMockGateway({ exposeOpenApi: true });
    servers.push(gateway);

    const result = await accessTest(process.cwd(), [], {}, {
      language: "typescript",
      deployed: {
        url: gateway.url,
        apiKey: VALID_KEY,
        otherServiceApiKey: OTHER_KEY,
      },
    });

    expect(result.ok).toBe(true);
    for (const id of GATEWAY_RULES) {
      expect(result.lines.find((l) => l.id === id)?.result).toBe("pass");
    }
  });

  it("uses explicit probeRoute when no .apsorc or OpenAPI document exists", async () => {
    const gateway = await startMockGateway({ exposeOpenApi: false });
    servers.push(gateway);

    const result = await accessTest(process.cwd(), [], {}, {
      language: "typescript",
      deployed: {
        url: gateway.url,
        apiKey: VALID_KEY,
        otherServiceApiKey: OTHER_KEY,
        probeRoute: "/Organizations",
      },
    });

    expect(result.ok).toBe(true);
    for (const id of GATEWAY_RULES) {
      expect(result.lines.find((l) => l.id === id)?.result).toBe("pass");
    }
  });

  it("fails R15 when the gateway refuses a valid API key", async () => {
    const gateway = await startMockGateway({ rejectValidKey: true });
    servers.push(gateway);

    const result = await accessTest(process.cwd(), [], {}, {
      deployed: {
        url: gateway.url,
        apiKey: VALID_KEY,
        otherServiceApiKey: OTHER_KEY,
        probeRoute: "/Organizations",
      },
    });

    expect(result.ok).toBe(false);
    expect(result.lines.find((l) => l.id === "R15")?.result).toBe("FAIL");
  });

  it("fails R16 when the gateway accepts another service's API key", async () => {
    const gateway = await startMockGateway({ acceptOtherKey: true });
    servers.push(gateway);

    const result = await accessTest(process.cwd(), [], {}, {
      deployed: {
        url: gateway.url,
        apiKey: VALID_KEY,
        otherServiceApiKey: OTHER_KEY,
        probeRoute: "/Organizations",
      },
    });

    expect(result.ok).toBe(false);
    expect(result.lines.find((l) => l.id === "R16")?.result).toBe("FAIL");
  });

  it("fails R16 when an optional other-service token is accepted", async () => {
    const gateway = await startMockGateway({ acceptOtherServiceToken: true });
    servers.push(gateway);

    const result = await accessTest(process.cwd(), [], {}, {
      deployed: {
        url: gateway.url,
        apiKey: VALID_KEY,
        otherServiceApiKey: OTHER_KEY,
        otherServiceToken: OTHER_SVC_TOKEN,
        probeRoute: "/Organizations",
      },
    });

    expect(result.ok).toBe(false);
    expect(result.lines.find((l) => l.id === "R16")?.result).toBe("FAIL");
    expect(JSON.stringify(result)).not.toContain(OTHER_SVC_TOKEN);
  });

  it("fails R17 when a forged x-apso-service-token header is trusted", async () => {
    const gateway = await startMockGateway({ acceptForgedToken: true });
    servers.push(gateway);

    const result = await accessTest(process.cwd(), [], {}, {
      deployed: {
        url: gateway.url,
        apiKey: VALID_KEY,
        otherServiceApiKey: OTHER_KEY,
        probeRoute: "/Organizations",
      },
    });

    expect(result.ok).toBe(false);
    expect(result.lines.find((l) => l.id === "R17")?.result).toBe("FAIL");
  });

  it("fails R17 when the gateway does not overwrite a forged header on valid API key calls", async () => {
    const gateway = await startMockGateway({ keepForgedHeaderWithValidKey: true });
    servers.push(gateway);

    const result = await accessTest(process.cwd(), [], {}, {
      deployed: {
        url: gateway.url,
        apiKey: VALID_KEY,
        otherServiceApiKey: OTHER_KEY,
        probeRoute: "/Organizations",
      },
    });

    expect(result.ok).toBe(false);
    expect(result.lines.find((l) => l.id === "R17")?.result).toBe("FAIL");
  });

  it("fails R18 when a request with no key is blocked at the gateway with 403", async () => {
    const gateway = await startMockGateway({ blockNoKeyAtGateway: true });
    servers.push(gateway);

    const result = await accessTest(process.cwd(), [], {}, {
      deployed: {
        url: gateway.url,
        apiKey: VALID_KEY,
        otherServiceApiKey: OTHER_KEY,
        probeRoute: "/Organizations",
      },
    });

    expect(result.ok).toBe(false);
    expect(result.lines.find((l) => l.id === "R18")?.result).toBe("FAIL");
  });

  it("fails R19 when CORS preflight allows x-api-key or wildcard headers", async () => {
    for (const badHeaders of ["Content-Type, x-api-key", "*"]) {
      // eslint-disable-next-line no-await-in-loop
      const gateway = await startMockGateway({ corsAllowHeaders: badHeaders });
      servers.push(gateway);

      // eslint-disable-next-line no-await-in-loop
      const result = await accessTest(process.cwd(), [], {}, {
        deployed: {
          url: gateway.url,
          apiKey: VALID_KEY,
          otherServiceApiKey: OTHER_KEY,
          probeRoute: "/Organizations",
        },
      });

      expect(result.ok).toBe(false);
      expect(result.lines.find((l) => l.id === "R19")?.result).toBe("FAIL");
    }
  });

  it("fails R20 when a key-table route is exposed", async () => {
    const gateway = await startMockGateway({ exposeKeyTable: true });
    servers.push(gateway);

    const result = await accessTest(process.cwd(), [], {}, {
      deployed: {
        url: gateway.url,
        apiKey: VALID_KEY,
        otherServiceApiKey: OTHER_KEY,
        probeRoute: "/Organizations",
      },
    });

    expect(result.ok).toBe(false);
    expect(result.lines.find((l) => l.id === "R20")?.result).toBe("FAIL");
  });

  it("fails R20 and redacts secrets when a response echoes the API key", async () => {
    const gateway = await startMockGateway({ echoApiKeyInBody: true });
    servers.push(gateway);
    const logs: string[] = [];

    const result = await accessTest(process.cwd(), [], {}, {
      log: (line) => logs.push(line),
      deployed: {
        url: gateway.url,
        apiKey: VALID_KEY,
        otherServiceApiKey: OTHER_KEY,
        probeRoute: "/Organizations",
      },
    });

    expect(result.ok).toBe(false);
    expect(result.lines.find((l) => l.id === "R20")?.result).toBe("FAIL");
    expect(JSON.stringify(result)).not.toContain(VALID_KEY);
    expect(logs.join("\n")).not.toContain(VALID_KEY);
  });

  it("checks optional directUrl for R20 (passes on 401, fails on 200)", async () => {
    const gateway = await startMockGateway();
    servers.push(gateway);

    const directRefuse = http.createServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Requires x-apso-service-token" }));
    });
    await new Promise<void>((resolve) => {
      directRefuse.listen(0, "127.0.0.1", resolve);
    });
    servers.push({
      close: () => new Promise((resolve) => { directRefuse.close(() => resolve()); }),
    });
    const refusePort = (directRefuse.address() as { port: number }).port;

    const passResult = await accessTest(process.cwd(), [], {}, {
      deployed: {
        url: gateway.url,
        apiKey: VALID_KEY,
        otherServiceApiKey: OTHER_KEY,
        directUrl: `http://127.0.0.1:${refusePort}`,
        probeRoute: "/Organizations",
      },
    });
    expect(passResult.ok).toBe(true);
    expect(passResult.lines.find((l) => l.id === "R20")?.result).toBe("pass");

    const directAccept = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
    });
    await new Promise<void>((resolve) => {
      directAccept.listen(0, "127.0.0.1", resolve);
    });
    servers.push({
      close: () => new Promise((resolve) => { directAccept.close(() => resolve()); }),
    });
    const acceptPort = (directAccept.address() as { port: number }).port;

    const failResult = await accessTest(process.cwd(), [], {}, {
      deployed: {
        url: gateway.url,
        apiKey: VALID_KEY,
        otherServiceApiKey: OTHER_KEY,
        directUrl: `http://127.0.0.1:${acceptPort}`,
        probeRoute: "/Organizations",
      },
    });
    expect(failResult.ok).toBe(false);
    expect(failResult.lines.find((l) => l.id === "R20")?.result).toBe("FAIL");
  });

  it("refuses to run when required environment variables are absent and makes zero HTTP calls", async () => {
    const gateway = await startMockGateway();
    servers.push(gateway);

    const missingBoth = await accessTest(process.cwd(), [], {}, {
      deployed: { url: gateway.url },
    });
    expect(missingBoth.ok).toBe(false);
    expect(missingBoth.steps[0].output).toContain("APSO_ACCESS_API_KEY");
    expect(missingBoth.steps[0].output).toContain(
      "APSO_ACCESS_OTHER_SERVICE_API_KEY"
    );
    expect(gateway.requests).toHaveLength(0);

    const missingOther = await accessTest(process.cwd(), [], {}, {
      deployed: { url: gateway.url, apiKey: VALID_KEY },
    });
    expect(missingOther.ok).toBe(false);
    expect(missingOther.steps[0].output).toContain(
      "APSO_ACCESS_OTHER_SERVICE_API_KEY"
    );
    expect(missingOther.steps[0].output).not.toContain(VALID_KEY);
    expect(gateway.requests).toHaveLength(0);

    const identical = await accessTest(process.cwd(), [], {}, {
      deployed: {
        url: gateway.url,
        apiKey: VALID_KEY,
        otherServiceApiKey: VALID_KEY,
      },
    });
    expect(identical.ok).toBe(false);
    expect(identical.steps[0].output).toContain("differ");
    expect(identical.steps[0].output).not.toContain(VALID_KEY);
    expect(gateway.requests).toHaveLength(0);

    const badUrl = await accessTest(process.cwd(), [], {}, {
      deployed: {
        url: "ftp://invalid.example",
        apiKey: VALID_KEY,
        otherServiceApiKey: OTHER_KEY,
      },
    });
    expect(badUrl.ok).toBe(false);
    expect(badUrl.steps[0].output).toContain("http:// or https://");
  });

  it("redactSecrets replaces all secret occurrences", () => {
    expect(
      redactSecrets(`key=${VALID_KEY} other=${OTHER_KEY}`, [VALID_KEY, OTHER_KEY])
    ).toBe("key=[REDACTED] other=[REDACTED]");
  });

  describe("CLI command `apso test access --url`", () => {
    const cliRoot = path.join(__dirname, "..", "..", "..");
    const cliBin = path.join(cliRoot, "bin", "run");

    const runCli = (args: string[], env: Record<string, string | undefined>, cwd?: string) =>
      new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          [cliBin, ...args],
          {
            cwd: cwd ?? cliRoot,
            env: {
              ...process.env,
              NODE_ENV: "production",
              NODE_OPTIONS: "",
              OCLIF_TS_NODE: "0",
              APSO_TELEMETRY: "0",
              APSO_ACCESS_API_KEY: "",
              APSO_ACCESS_OTHER_SERVICE_API_KEY: "",
              APSO_ACCESS_USER_TOKEN: "",
              APSO_ACCESS_OTHER_SERVICE_TOKEN: "",
              APSO_ACCESS_DIRECT_URL: "",
              APSO_ACCESS_ROUTE: "",
              ...env,
            },
            encoding: "utf8",
          },
          (error, stdout, stderr) => {
            const code = error && typeof (error as any).code === "number" ? (error as any).code : error ? 1 : 0;
            resolve({ status: code, stdout: stdout ?? "", stderr: stderr ?? "" });
          }
        );
      });

    it("prints per-rule JSON and exits 0 on pass, exits 1 on rule failure, and never prints keys", async () => {
      const passing = await startMockGateway();
      const failing = await startMockGateway({ corsAllowHeaders: "x-api-key" });
      servers.push(passing, failing);

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-access-cli-"));
      try {
        const schemaPath = path.join(tmpDir, "test.apsorc");
        fs.writeFileSync(schemaPath, JSON.stringify(SCHEMA));

        const okJson = await runCli(
          ["test", "access", "--url", passing.url, "--schema", schemaPath, "--json"],
          {
            APSO_ACCESS_API_KEY: VALID_KEY,
            APSO_ACCESS_OTHER_SERVICE_API_KEY: OTHER_KEY,
          },
          tmpDir
        );
        expect(okJson.status).toBe(0);
        expect(okJson.stdout).not.toContain(VALID_KEY);
        expect(okJson.stdout).not.toContain(OTHER_KEY);
        expect(okJson.stderr).not.toContain(VALID_KEY);
        const parsed = JSON.parse(okJson.stdout);
        expect(parsed.ok).toBe(true);
        expect(parsed.lines).toHaveLength(RULES.length);
        for (const id of GATEWAY_RULES) {
          expect(parsed.lines.find((l: any) => l.id === id)?.result).toBe("pass");
        }

        const okText = await runCli(
          ["test", "access", "--url", passing.url, "--schema", schemaPath],
          {
            APSO_ACCESS_API_KEY: VALID_KEY,
            APSO_ACCESS_OTHER_SERVICE_API_KEY: OTHER_KEY,
          },
          tmpDir
        );
        expect(okText.status).toBe(0);
        expect(okText.stdout).toContain("R15");
        expect(okText.stdout).toContain("R20");
        expect(okText.stdout).toContain("Access rules passed.");
        expect(okText.stdout).not.toContain(VALID_KEY);
        expect(okText.stdout).not.toContain(OTHER_KEY);

        const failJson = await runCli(
          ["test", "access", "--url", failing.url, "--schema", schemaPath, "--json"],
          {
            APSO_ACCESS_API_KEY: VALID_KEY,
            APSO_ACCESS_OTHER_SERVICE_API_KEY: OTHER_KEY,
          },
          tmpDir
        );
        expect(failJson.status).toBe(1);
        const parsedFail = JSON.parse(failJson.stdout);
        expect(parsedFail.ok).toBe(false);
        expect(parsedFail.lines.find((l: any) => l.id === "R19")?.result).toBe("FAIL");

        const missingEnv = await runCli(
          ["test", "access", "--url", passing.url, "--json"],
          {},
          tmpDir
        );
        expect(missingEnv.status).toBe(1);
        const parsedMissing = JSON.parse(missingEnv.stdout);
        expect(parsedMissing.ok).toBe(false);
        expect(parsedMissing.steps[0].output).toContain("APSO_ACCESS_API_KEY");
        expect(parsedMissing.steps[0].output).toContain(
          "APSO_ACCESS_OTHER_SERVICE_API_KEY"
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
