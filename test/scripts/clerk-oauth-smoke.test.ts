import { describe, expect, it } from "@jest/globals";
import { execFile, execFileSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { pathToFileURL } from "url";
import ts from "typescript";
import { TypeScriptGenerator } from "../../src/lib/generators/typescript";
import { Entity, GeneratorConfig } from "../../src/lib/types";

const root = path.resolve(__dirname, "../..");
const fixturePath = path.join(root, "scripts/fixtures/clerk-oauth.mjs");
const preloadPath = path.join(root, "scripts/fixtures/clerk-mock-fetch.mjs");
const fixtureUrl = pathToFileURL(fixturePath).href;
const preloadUrl = pathToFileURL(preloadPath).href;
const issuer = "http://127.0.0.1:4100";
const base = "http://127.0.0.1:4200";
const mcpResource = `${base}/mcp`;
const secretKey = "sk_test_smoke";

const keyPair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const privateKeyPem = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const publicKeyPem = keyPair.publicKey.export({ type: "spki", format: "pem" }) as string;

const entities: Entity[] = [
  { name: "Organization", fields: [{ name: "name", type: "text" }] },
  {
    name: "Invoice",
    fields: [{ name: "total", type: "integer" }],
    permissions: { read: ["admin"], delete: ["admin"] },
    mcp: { read: true, create: true, update: ["admin"], delete: true },
  },
];

const generatorConfig: GeneratorConfig = {
  rootFolder: "/tmp/clerk-oauth-smoke-test",
  entities,
  relationshipMap: {},
  apiType: "rest",
  language: "typescript",
};

interface MockCall {
  method: string;
  url: string;
  organizationId: string | null;
  userId: string | null;
  authorization: string | null;
  status: number;
}

const runEsmAsync = (source: string, env: Record<string, string | undefined> = {}): Promise<any> =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ["--input-type=module", "-e", source],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, ...env },
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`${error.message}\n${stderr}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (parseError) {
          reject(parseError);
        }
      }
    );
  });

const runEsm = (source: string, env: Record<string, string | undefined> = {}) => {
  const output = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", source],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...env },
    }
  );
  return JSON.parse(output);
};

const mintRoleless = (payload: Record<string, unknown>, opts: Record<string, unknown> = {}): string => {
  const result = runEsm(
    `import { mintClerkOAuthToken } from ${JSON.stringify(fixtureUrl)};
     const token = mintClerkOAuthToken(${JSON.stringify(payload)}, {
       key: ${JSON.stringify(privateKeyPem)},
       ...${JSON.stringify(opts)},
     });
     console.log(JSON.stringify({ token }));`
  );
  return result.token;
};

const mintSession = (payload: Record<string, unknown>): string => {
  const now = Math.floor(Date.now() / 1000);
  const body = { iat: now, exp: now + 600, ...payload };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const head = `${encode({ alg: "RS256", typ: "JWT", kid: "k1" })}.${encode(body)}`;
  const sig = crypto.sign("sha256", Buffer.from(head), keyPair.privateKey).toString("base64url");
  return `${head}.${sig}`;
};

const parseAndVerifyJwt = (token: string) => {
  const parts = token.split(".");
  expect(parts).toHaveLength(3);
  const [headerPart, payloadPart, sigPart] = parts;
  const protectedHeader = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
  const valid = crypto.verify(
    "sha256",
    Buffer.from(`${headerPart}.${payloadPart}`),
    publicKeyPem,
    Buffer.from(sigPart, "base64url")
  );
  if (!valid) throw new Error("Invalid JWT signature");
  return { protectedHeader, payload };
};

class ForbiddenError extends Error {
  statusCode = 403;
}

class UnauthorizedError extends Error {
  statusCode = 401;
}

const noDecoration = () => null;
const decorator = () => noDecoration;

const runGenerated = (
  source: string,
  modules: Record<string, any>,
  globals: Record<string, unknown> = {}
) => {
  const js = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.CommonJS,
      experimentalDecorators: true,
      emitDecoratorMetadata: false,
    },
  }).outputText;
  const anything: any = new Proxy(class Stub {}, {
    get: (_target, key) => (key === "__esModule" ? false : anything),
    apply: () => anything,
    construct: () => ({}),
  });
  const mod = { exports: {} as any };
  // eslint-disable-next-line no-new-func
  new Function("require", "module", "exports", ...Object.keys(globals), js)(
    (name: string) => modules[name] ?? anything,
    mod,
    mod.exports,
    ...Object.values(globals)
  );
  return mod.exports;
};

interface HandlerState {
  mode: "admin" | "member" | "unavailable";
  calls: MockCall[];
}

const invokeHandler = (
  state: HandlerState,
  req: { method: string; url: string; authorization?: string }
) => {
  const result = runEsm(
    `import { createClerkMembershipHandler } from ${JSON.stringify(fixtureUrl)};
     const h = createClerkMembershipHandler({ secretKey: ${JSON.stringify(secretKey)}, mode: ${JSON.stringify(state.mode)} });
     const response = h.handleRequest(${JSON.stringify(req)});
     console.log(JSON.stringify({ response, recorded: h.getCalls() }));`
  );
  state.calls.push(...result.recorded);
  return result.response as { status: number; body: unknown };
};

const createGuards = async (state: HandlerState) => {
  const generator = new TypeScriptGenerator(generatorConfig);
  const files = await generator.generateGuards(entities, {
    provider: "clerk",
    jwt: { issuer, authorizedParties: ["http://localhost:3000"] },
  });
  const source = (name: string) => files.find((f) => f.path === `guards/${name}.guard.ts`)!.content;
  const mcpExtension = "x-apso-mcp";
  const requestExports = runGenerated(files.find((f) => f.path === "guards/request.ts")!.content, {});
  const modules = {
    "@nestjs/common": {
      Injectable: decorator,
      ForbiddenException: ForbiddenError,
      UnauthorizedException: UnauthorizedError,
      SetMetadata: () => noDecoration,
    },
    "@nestjs/core": { Reflector: class {} },
    "@apso/mcp": { MCP_EXTENSION: mcpExtension },
    "./request": requestExports,
    jose: {
      createRemoteJWKSet: () => ({}),
      decodeJwt: (token: string) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")),
      jwtVerify: async (token: string, _keys: unknown, options: { issuer: string; requiredClaims?: string[] }) => {
        const verified = parseAndVerifyJwt(token);
        if (verified.payload.iss !== options.issuer) throw new Error("wrong issuer");
        if (options.requiredClaims?.includes("exp") && typeof verified.payload.exp !== "number") {
          throw new Error("missing exp");
        }
        return verified;
      },
    },
  };
  const { AuthGuard, IS_PUBLIC_KEY } = runGenerated(source("auth"), modules, {
    process: { env: { CLERK_SECRET_KEY: secretKey, MCP_RESOURCE_URL: mcpResource } },
    fetch: async (url: URL, options: RequestInit = {}) => {
      const headers = new Headers(options.headers);
      const response = invokeHandler(state, {
        method: options.method ?? "GET",
        url: url.toString(),
        authorization: headers.get("authorization") ?? undefined,
      });
      return {
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        json: async () => response.body,
      };
    },
  });
  const reflector = {
    getAllAndOverride: () => null,
    get: (key: string) => (key === "swagger/apiExtension" ? { [mcpExtension]: {} } : null),
  };
  const { PermissionGuard } = runGenerated(source("permission"), {
    ...modules,
    "./auth.guard": { IS_PUBLIC_KEY },
  });
  return {
    authGuard: new AuthGuard(reflector),
    permissionGuard: new PermissionGuard(reflector),
  };
};

const runRequest = async (
  guards: Awaited<ReturnType<typeof createGuards>>,
  options: { token: string; method: string; reqPath: string; isMcp: boolean }
) => {
  const { token, method, reqPath, isMcp } = options;
  const request: Record<string, any> = {
    method,
    path: reqPath,
    route: { path: reqPath },
    headers: { authorization: `Bearer ${token}` },
    ...(isMcp ? { apso: { mcp: true } } : {}),
  };
  const context = {
    getHandler: () => null,
    getClass: () => null,
    switchToHttp: () => ({ getRequest: () => request }),
  };
  const auth = await guards.authGuard.authenticate(request);
  try {
    const allowed = await guards.permissionGuard.canActivate(context);
    return { status: allowed ? 200 : 403, auth, error: "" };
  } catch (error) {
    return {
      status: error instanceof ForbiddenError ? 403 : 500,
      auth,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

const listen = (server: http.Server): Promise<string> =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });

const close = (server: http.Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
  });

describe("roleless Clerk OAuth token smoke harness", () => {
  it("[445.1] allows REST and MCP admin-only operations for org:admin and rewrites Clerk fetches via preload", async () => {
    const constants = runEsm(
      `import {
         CLERK_MOCK_ORIGIN_ENV,
         CLERK_API_ORIGIN,
         DEFAULT_CLERK_SECRET,
         createClerkMembershipHandler,
         mintClerkOAuthToken,
       } from ${JSON.stringify(fixtureUrl)};
       const rejectedO = (() => {
         try {
           mintClerkOAuthToken({ sub: "user_2abc", o: { id: "org_1", rol: "admin" } }, { key: ${JSON.stringify(privateKeyPem)} });
           return false;
         } catch {
           return true;
         }
       })();
       const badMode = (() => {
         try {
           createClerkMembershipHandler({ mode: "bogus" });
           return false;
         } catch {
           return true;
         }
       })();
       const h = createClerkMembershipHandler({ secretKey: DEFAULT_CLERK_SECRET, mode: "admin" });
       const badSetMode = (() => {
         try {
           h.setMode("bogus");
           return false;
         } catch {
           return true;
         }
       })();
       const notFoundMethod = h.handleRequest({ method: "POST", url: "/v1/organizations/org_1/memberships?user_id=user_2abc", authorization: "Bearer sk_test_smoke" });
       const notFoundPath = h.handleRequest({ method: "GET", url: "/v1/unknown?user_id=user_2abc", authorization: "Bearer sk_test_smoke" });
       const notFoundUser = h.handleRequest({ method: "GET", url: "/v1/organizations/org_1/memberships", authorization: "Bearer sk_test_smoke" });
       const unauthorized = h.handleRequest({ method: "GET", url: "https://api.clerk.com/v1/organizations/org%201/memberships?user_id=user_2abc", authorization: "Bearer wrong" });
       const ok = h.handleRequest({ method: "GET", url: "https://api.clerk.com/v1/organizations/org%201/memberships?user_id=user_2abc", authorization: "Bearer sk_test_smoke" });
       const copy = h.getCalls();
       copy[0].status = 999;
       const intact = h.getCalls()[0].status === 404;
       h.resetCalls();
       const afterReset = h.getCalls().length;
       console.log(JSON.stringify({
         CLERK_MOCK_ORIGIN_ENV,
         CLERK_API_ORIGIN,
         DEFAULT_CLERK_SECRET,
         rejectedO,
         badMode,
         badSetMode,
         notFoundMethod: notFoundMethod.status,
         notFoundPath: notFoundPath.status,
         notFoundUser: notFoundUser.status,
         unauthorized: unauthorized.status,
         ok,
         intact,
         afterReset,
       }));`
    );
    expect(constants.CLERK_MOCK_ORIGIN_ENV).toBe("AUTH_SMOKE_CLERK_MOCK_URL");
    expect(constants.CLERK_API_ORIGIN).toBe("https://api.clerk.com");
    expect(constants.DEFAULT_CLERK_SECRET).toBe("sk_test_smoke");
    expect(constants.rejectedO).toBe(true);
    expect(constants.badMode).toBe(true);
    expect(constants.badSetMode).toBe(true);
    expect(constants.notFoundMethod).toBe(404);
    expect(constants.notFoundPath).toBe(404);
    expect(constants.notFoundUser).toBe(404);
    expect(constants.unauthorized).toBe(401);
    expect(constants.ok).toEqual({
      status: 200,
      body: {
        data: [
          {
            organization: { id: "org 1" },
            public_user_data: { user_id: "user_2abc" }, // eslint-disable-line camelcase
            role: "org:admin",
          },
        ],
      },
    });
    expect(constants.intact).toBe(true);
    expect(constants.afterReset).toBe(0);

    const token = mintRoleless({
      iss: issuer,
      sub: "user_2abc",
      azp: "http://localhost:3000",
      org_id: "org_1", // eslint-disable-line camelcase
      aud: mcpResource,
      unused: undefined,
    });
    const verified = parseAndVerifyJwt(token);
    expect(verified.protectedHeader).toEqual({ alg: "RS256", typ: "at+jwt", kid: "k1" });
    expect(verified.payload).not.toHaveProperty("o");
    expect(verified.payload).not.toHaveProperty("unused");
    expect(verified.payload.exp - verified.payload.iat).toBe(600);

    const state: HandlerState = { mode: "admin", calls: [] };
    const guards = await createGuards(state);
    const restList = await runRequest(guards, { token, method: "GET", reqPath: "/Invoices", isMcp: false });
    const mcpList = await runRequest(guards, { token, method: "GET", reqPath: "/Invoices", isMcp: true });
    const restDelete = await runRequest(guards, { token, method: "DELETE", reqPath: "/Invoices/1", isMcp: false });
    const mcpDelete = await runRequest(guards, { token, method: "DELETE", reqPath: "/Invoices/2", isMcp: true });
    expect([restList.status, mcpList.status, restDelete.status, mcpDelete.status]).toEqual([200, 200, 200, 200]);
    expect(restList.auth).toMatchObject({ organizationId: "org_1", roles: [], membershipRole: "admin" });
    expect(state.calls.length).toBeGreaterThanOrEqual(4);
    for (const call of state.calls) {
      expect(call).toMatchObject({
        authorization: `Bearer ${secretKey}`,
        organizationId: "org_1",
        userId: "user_2abc",
        status: 200,
      });
    }

    const clerkRequests: Array<{ method?: string; url?: string; authorization?: string; extra?: string; body?: string }> = [];
    const otherRequests: Array<{ method?: string; url?: string }> = [];
    const clerkServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        clerkRequests.push({
          method: req.method,
          url: req.url,
          authorization: req.headers.authorization,
          extra: req.headers["x-smoke-header"] as string | undefined,
          body,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
      });
    });
    const otherServer = http.createServer((req, res) => {
      otherRequests.push({ method: req.method, url: req.url });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const clerkMockUrl = await listen(clerkServer);
    const otherUrl = await listen(otherServer);
    try {
      // 1) Proves NODE_OPTIONS appends --import cleanly alongside an existing flag and rewrites live HTTP fetches.
      const nodeOptionsResult = await runEsmAsync(
        `const controller = new AbortController();
         await fetch(new URL("https://api.clerk.com/v1/organizations/org_1/memberships?user_id=user_2abc"), {
           method: "GET",
           headers: { Authorization: "Bearer sk_test_smoke", "x-smoke-header": "url-input" },
           redirect: "error",
           signal: controller.signal,
         });
         const req = new Request("https://api.clerk.com/v1/organizations/org_1/memberships?user_id=user_2abc", {
           method: "POST",
           headers: { Authorization: "Bearer sk_test_smoke", "x-smoke-header": "request-input" },
           redirect: "error",
           signal: controller.signal,
           body: JSON.stringify({ hello: "world" }),
         });
         await fetch(req);
         await fetch("https://api.clerk.com/v1/organizations/org_1/memberships?user_id=string_input", {
           method: "GET",
           headers: { Authorization: "Bearer sk_test_smoke", "x-smoke-header": "string-input" },
         });
         await fetch(${JSON.stringify(`${otherUrl}/health`)});
         console.log(JSON.stringify({ nodeOptions: process.env.NODE_OPTIONS }));`,
        {
          AUTH_SMOKE_CLERK_MOCK_URL: clerkMockUrl,
          NODE_OPTIONS: `--no-warnings --import=${preloadUrl}`,
        }
      );
      expect(nodeOptionsResult.nodeOptions).toContain("--no-warnings");
      expect(nodeOptionsResult.nodeOptions).toContain(`--import=${preloadUrl}`);
      expect(clerkRequests).toEqual([
        {
          method: "GET",
          url: "/v1/organizations/org_1/memberships?user_id=user_2abc",
          authorization: "Bearer sk_test_smoke",
          extra: "url-input",
          body: "",
        },
        {
          method: "POST",
          url: "/v1/organizations/org_1/memberships?user_id=user_2abc",
          authorization: "Bearer sk_test_smoke",
          extra: "request-input",
          body: JSON.stringify({ hello: "world" }),
        },
        {
          method: "GET",
          url: "/v1/organizations/org_1/memberships?user_id=string_input",
          authorization: "Bearer sk_test_smoke",
          extra: "string-input",
          body: "",
        },
      ]);
      expect(otherRequests).toEqual([{ method: "GET", url: "/health" }]);

      // 2) Verifies redirect, signal, headers, method, and pass-through arguments handed to original fetch.
      const capturedResult = await runEsmAsync(
        `const seen = [];
         globalThis.fetch = async (input, init) => {
           const req = input instanceof Request ? input : null;
           const headers = new Headers(req ? req.headers : init?.headers);
           seen.push({
             url: req ? req.url : String(input),
             method: req ? req.method : init?.method ?? "GET",
             authorization: headers.get("authorization"),
             redirect: req ? req.redirect : init?.redirect,
             hasSignal: Boolean(req ? req.signal : init?.signal),
             body: req && req.body ? await req.text() : init?.body ?? "",
           });
           return new Response("{}", { status: 200 });
         };
         await import(${JSON.stringify(preloadUrl)});
         const controller = new AbortController();
         await fetch(new URL("https://api.clerk.com/v1/organizations/org_1/memberships?user_id=user_2abc"), {
           method: "GET",
           headers: { Authorization: "Bearer sk_test_smoke" },
           redirect: "error",
           signal: controller.signal,
         });
         await fetch(new Request("https://api.clerk.com/v1/organizations/org_1/memberships?user_id=user_2abc", {
           method: "POST",
           headers: { Authorization: "Bearer sk_test_smoke" },
           redirect: "error",
           signal: controller.signal,
           body: JSON.stringify({ hello: "world" }),
         }));
         await fetch(${JSON.stringify(`${otherUrl}/health`)});
         console.log(JSON.stringify({ seen }));`,
        {
          AUTH_SMOKE_CLERK_MOCK_URL: clerkMockUrl,
          NODE_OPTIONS: "",
        }
      );
      expect(capturedResult.seen[0]).toMatchObject({
        url: `${clerkMockUrl}/v1/organizations/org_1/memberships?user_id=user_2abc`,
        method: "GET",
        authorization: "Bearer sk_test_smoke",
        redirect: "error",
        hasSignal: true,
        body: "",
      });
      expect(capturedResult.seen[1]).toMatchObject({
        url: `${clerkMockUrl}/v1/organizations/org_1/memberships?user_id=user_2abc`,
        method: "POST",
        authorization: "Bearer sk_test_smoke",
        redirect: "error",
        hasSignal: true,
        body: JSON.stringify({ hello: "world" }),
      });
      expect(capturedResult.seen[2]).toMatchObject({
        url: `${otherUrl}/health`,
        method: "GET",
      });

      // 3) Leaves globalThis.fetch untouched when AUTH_SMOKE_CLERK_MOCK_URL is unset.
      const unsetResult = await runEsmAsync(
        `const before = globalThis.fetch;
         await import(${JSON.stringify(preloadUrl)});
         console.log(JSON.stringify({ unchanged: globalThis.fetch === before }));`,
        { AUTH_SMOKE_CLERK_MOCK_URL: "", NODE_OPTIONS: "" }
      );
      expect(unsetResult.unchanged).toBe(true);
    } finally {
      await close(clerkServer);
      await close(otherServer);
    }
  });

  it("[445.2] refuses REST and MCP admin-only operations for org:member membership", async () => {
    const token = mintRoleless({
      iss: issuer,
      sub: "user_2abc",
      azp: "http://localhost:3000",
      org_id: "org_1", // eslint-disable-line camelcase
      aud: mcpResource,
    });
    const state: HandlerState = { mode: "member", calls: [] };
    const guards = await createGuards(state);
    const restList = await runRequest(guards, { token, method: "GET", reqPath: "/Invoices", isMcp: false });
    const restDelete = await runRequest(guards, { token, method: "DELETE", reqPath: "/Invoices/1", isMcp: false });
    const mcpList = await runRequest(guards, { token, method: "GET", reqPath: "/Invoices", isMcp: true });
    const mcpDelete = await runRequest(guards, { token, method: "DELETE", reqPath: "/Invoices/1", isMcp: true });
    expect([restList.status, restDelete.status, mcpList.status, mcpDelete.status]).toEqual([403, 403, 403, 403]);
    expect(mcpList.error).toContain("invoice:read");
    expect(mcpDelete.error).toContain("invoice:delete");
    expect(state.calls.length).toBeGreaterThanOrEqual(4);
    for (const call of state.calls) {
      expect(call).toMatchObject({
        authorization: `Bearer ${secretKey}`,
        organizationId: "org_1",
        userId: "user_2abc",
        status: 200,
      });
    }
  });

  it("[445.3] refuses admin-only operations when aud does not match MCP_RESOURCE_URL", async () => {
    const token = mintRoleless({
      iss: issuer,
      sub: "user_2abc",
      azp: "http://localhost:3000",
      org_id: "org_1", // eslint-disable-line camelcase
      aud: "https://other.example",
    });
    const state: HandlerState = { mode: "admin", calls: [] };
    const guards = await createGuards(state);
    const restList = await runRequest(guards, { token, method: "GET", reqPath: "/Invoices", isMcp: false });
    const restDelete = await runRequest(guards, { token, method: "DELETE", reqPath: "/Invoices/1", isMcp: false });
    const mcpList = await runRequest(guards, { token, method: "GET", reqPath: "/Invoices", isMcp: true });
    const mcpDelete = await runRequest(guards, { token, method: "DELETE", reqPath: "/Invoices/1", isMcp: true });
    expect([restList.status, restDelete.status, mcpList.status, mcpDelete.status]).toEqual([403, 403, 403, 403]);
    expect(state.calls).toHaveLength(0);
  });

  it("[445.4] refuses admin-only operations when the Clerk membership API is unavailable", async () => {
    const token = mintRoleless({
      iss: issuer,
      sub: "user_2abc",
      azp: "http://localhost:3000",
      org_id: "org_1", // eslint-disable-line camelcase
      aud: mcpResource,
    });
    const state: HandlerState = { mode: "unavailable", calls: [] };
    const guards = await createGuards(state);
    const restList = await runRequest(guards, { token, method: "GET", reqPath: "/Invoices", isMcp: false });
    const restDelete = await runRequest(guards, { token, method: "DELETE", reqPath: "/Invoices/1", isMcp: false });
    const mcpList = await runRequest(guards, { token, method: "GET", reqPath: "/Invoices", isMcp: true });
    const mcpDelete = await runRequest(guards, { token, method: "DELETE", reqPath: "/Invoices/1", isMcp: true });
    expect([restList.status, restDelete.status, mcpList.status, mcpDelete.status]).toEqual([403, 403, 403, 403]);
    expect(mcpList.error).toContain("invoice:read");
    expect(mcpDelete.error).toContain("invoice:delete");
    expect(state.calls.length).toBeGreaterThanOrEqual(4);
    for (const call of state.calls) {
      expect(call).toMatchObject({
        authorization: `Bearer ${secretKey}`,
        organizationId: "org_1",
        userId: "user_2abc",
        status: 503,
      });
    }
  });

  it("[445.5] refuses admin-only operations when granted_orgs excludes org_id", async () => {
    const token = mintRoleless({
      iss: issuer,
      sub: "user_2abc",
      azp: "http://localhost:3000",
      org_id: "org_1", // eslint-disable-line camelcase
      granted_orgs: [{ id: "org_2" }], // eslint-disable-line camelcase
      aud: mcpResource,
    });
    const state: HandlerState = { mode: "admin", calls: [] };
    const guards = await createGuards(state);
    const restList = await runRequest(guards, { token, method: "GET", reqPath: "/Invoices", isMcp: false });
    const restDelete = await runRequest(guards, { token, method: "DELETE", reqPath: "/Invoices/1", isMcp: false });
    const mcpList = await runRequest(guards, { token, method: "GET", reqPath: "/Invoices", isMcp: true });
    const mcpDelete = await runRequest(guards, { token, method: "DELETE", reqPath: "/Invoices/1", isMcp: true });
    expect([restList.status, restDelete.status, mcpList.status, mcpDelete.status]).toEqual([403, 403, 403, 403]);
    expect(mcpList.error).toContain("invoice:read");
    expect(mcpDelete.error).toContain("invoice:delete");
    expect(state.calls).toHaveLength(0);
  });

  it("[445.6] keeps generated api.clerk.com templates and existing Clerk session token fixture intact", async () => {
    expect(fs.readFileSync(path.join(root, "src/lib/templates/guards/jwt-auth.guard.eta"), "utf8")).toContain(
      "https://api.clerk.com"
    );
    expect(fs.readFileSync(path.join(root, "src/lib/templates/go/middleware/auth.eta"), "utf8")).toContain(
      "https://api.clerk.com"
    );
    expect(fs.readFileSync(path.join(root, "src/lib/templates/python/auth.eta"), "utf8")).toContain(
      'HTTPSConnection("api.clerk.com"'
    );

    const authSmoke = fs.readFileSync(path.join(root, "scripts/auth-smoke.mjs"), "utf8");
    expect(authSmoke).toContain('{ id: org, rol: "admin", slg: "acme" }');
    expect(authSmoke).toContain('cases["clerk-oauth"]');

    const sessionToken = mintSession({
      iss: issuer,
      sub: "user_2abc",
      azp: "http://localhost:3000",
      sid: "sess_1",
      v: 2,
      o: { id: "org_1", rol: "admin", slg: "acme" },
    });
    const state: HandlerState = { mode: "admin", calls: [] };
    const guards = await createGuards(state);
    const restList = await runRequest(guards, { token: sessionToken, method: "GET", reqPath: "/Invoices", isMcp: false });
    const restDelete = await runRequest(guards, { token: sessionToken, method: "DELETE", reqPath: "/Invoices/1", isMcp: false });
    const mcpList = await runRequest(guards, { token: sessionToken, method: "GET", reqPath: "/Invoices", isMcp: true });
    const mcpDelete = await runRequest(guards, { token: sessionToken, method: "DELETE", reqPath: "/Invoices/2", isMcp: true });
    expect(restList.auth.organizationId).toBe("org_1");
    expect(restList.auth.roles).toContain("admin");
    expect([restList.status, restDelete.status, mcpList.status, mcpDelete.status]).toEqual([200, 200, 200, 200]);
    expect(state.calls).toHaveLength(0);
  });
});
