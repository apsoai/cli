import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";
import * as fs from "fs";
import * as http from "http";
import type { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";
import Login from "../../src/commands/login";
import Logout from "../../src/commands/logout";
import * as telemetry from "../../src/lib/telemetry/telemetry";

const root = path.resolve(__dirname, "../..");
const REVOKE_PATH = "/api/auth/cli/logout";
const REVOKE_URL = `https://api.test${REVOKE_PATH}`;
const WARNING = "Platform session not revoked. Local credentials cleared.";
const ENV_KEYS = ["APSO_CONFIG_DIR", "APSO_CACHE_DIR", "APSO_TOKEN", "APSO_API_URL", "APSO_WEB_URL", "APSO_WORKSPACE_ID"];

type Call = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  credentialsFileExisted: boolean;
};
type Answer = (init: RequestInit) => Promise<Response>;

const realFetch = global.fetch;
let savedEnv: Record<string, string | undefined>;
let savedExitCode: typeof process.exitCode;
let configDir: string;
let calls: Call[];
let output: string[];
let warnings: string[];

const credentialsPath = () => path.join(configDir, "credentials.json");
const configPath = () => path.join(configDir, "config.json");

const noop = () => {
  /* no-op */
};

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const signIn = (expiresAt = "2099-01-01T00:00:00.000Z", token = "token-1") => {
  fs.writeFileSync(
    credentialsPath(),
    JSON.stringify({
      tokens: { accessToken: token, refreshToken: token, expiresAt, tokenType: "Bearer" },
      user: { id: "user-1", email: "user@example.com" },
      updatedAt: "2026-01-01T00:00:00.000Z",
      cliVersion: "0.0.0",
    })
  );
  fs.writeFileSync(
    configPath(),
    JSON.stringify({
      activeWorkspaceId: "7",
      activeWorkspaceSlug: "my-team",
      activeWorkspaceName: "My Team",
    })
  );
};

const mockPlatform = (answer: Answer) => {
  const fetchMock = async (input: unknown, init: RequestInit = {}) => {
    calls.push({
      url: String(input),
      method: String(init.method),
      headers: { ...(init.headers as Record<string, string>) },
      body: String(init.body ?? ""),
      credentialsFileExisted: fs.existsSync(credentialsPath()),
    });
    return answer(init);
  };
  global.fetch = fetchMock as unknown as typeof fetch;
};

const revokeCalls = () => calls.filter((c) => c.method === "POST" && c.url === REVOKE_URL);

// Run a command and give the error it ends with, or null for exit code 0.
const runCommand = async (
  command: typeof Login | typeof Logout,
  args: string[] = []
): Promise<Error | null> => {
  process.exitCode = undefined;
  try {
    await command.run(args, root);
  } catch (error) {
    return error as Error;
  }
  expect(process.exitCode ?? 0).toBe(0);
  return null;
};

const expectLocalStateCleared = () => {
  expect(fs.existsSync(credentialsPath())).toBe(false);
  // eslint-disable-next-line unicorn/prefer-json-parse-buffer
  const config = JSON.parse(fs.readFileSync(configPath(), "utf8"));
  expect(config).not.toHaveProperty("activeWorkspaceId");
  expect(config).not.toHaveProperty("activeWorkspaceSlug");
  expect(config).not.toHaveProperty("activeWorkspaceName");
};

describe("apso logout (#358)", () => {
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    savedExitCode = process.exitCode;
    for (const key of ENV_KEYS) delete process.env[key];

    configDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-logout-"));
    process.env.APSO_CONFIG_DIR = configDir;
    process.env.APSO_CACHE_DIR = path.join(configDir, "cache");
    process.env.APSO_API_URL = "https://api.test";
    signIn();

    calls = [];
    output = [];
    warnings = [];
    mockPlatform(async () => json(200, { success: true }));

    for (const command of [Login, Logout]) {
      jest.spyOn(command.prototype, "log").mockImplementation((...args: unknown[]) => {
        output.push(args.map(String).join(" "));
      });
    }
    // oclif prints a warning with one console.error call.
    jest.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
    jest.spyOn(telemetry, "captureException").mockImplementation(noop);
    jest.spyOn(telemetry, "capturePostHogException").mockImplementation(noop);
    jest.spyOn(telemetry, "track").mockImplementation(noop);
    jest.spyOn(telemetry, "shutdownTelemetry").mockImplementation(async () => noop());
  });

  afterEach(() => {
    jest.restoreAllMocks();
    global.fetch = realFetch;
    process.exitCode = savedExitCode;
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  test("[358.1] revokes the stored token and clears local credentials", async () => {
    expect(await runCommand(Logout)).toBeNull();

    expect(revokeCalls()).toHaveLength(1);
    expect(revokeCalls()[0].credentialsFileExisted).toBe(true);
    expectLocalStateCleared();
    expect(output).toEqual(["Logged out from user@example.com"]);
    expect(warnings).toEqual([]);
  });

  test("keeps a new login that finishes during the revoke request", async () => {
    mockPlatform(async () => {
      signIn(undefined, "new-token");
      return json(200, { success: true });
    });

    expect(await runCommand(Logout)).toBeNull();

    expect(revokeCalls()).toHaveLength(1);
    expect(revokeCalls()[0].headers.Authorization).toBe("Bearer token-1");
    expect(fs.readFileSync(credentialsPath(), "utf8")).toContain("new-token");
    expect(fs.readFileSync(configPath(), "utf8")).toContain('"activeWorkspaceId":"7"');
    expect(output).toEqual(["Logged out from user@example.com. Current login kept."]);
  });

  test("[358.2] clears local credentials and prints one warning line when the revoke call fails", async () => {
    const limits: Array<() => void> = [];
    let abortedByLimit = false;
    const failures: Record<string, Answer> = {
      "status 401": async () => json(401, { error: "Unauthorized" }),
      "status 404": async () => json(404, { error: "Not found" }),
      "status 500": async () => json(500, { error: "Server error" }),
      "status 200 and body {}": async () => json(200, {}),
      "a network error": async () => {
        throw new TypeError("fetch failed");
      },
      "a request timeout": async (init) => {
        // Fire the 10 second limit of the request now, so the test does not wait for it.
        expect(limits).toHaveLength(1);
        expect(init.signal?.aborted).toBe(false);
        limits[0]();
        expect(init.signal?.aborted).toBe(true);
        abortedByLimit = true;
        throw new DOMException("The operation was aborted", "AbortError");
      },
    };

    const realSetTimeout = global.setTimeout;
    jest.spyOn(global, "setTimeout").mockImplementation(((
      callback: () => void,
      delay?: number
    ) => {
      if (delay === 10_000) limits.push(callback);
      return realSetTimeout(callback, delay);
    }) as typeof setTimeout);

    const results: Record<string, unknown> = {};
    for (const [failure, answer] of Object.entries(failures)) {
      signIn();
      calls = [];
      output = [];
      warnings = [];
      limits.length = 0;
      mockPlatform(answer);

      // The cases share the console and the config directory, so they run in sequence.
      // eslint-disable-next-line no-await-in-loop
      const error = await runCommand(Logout);

      expectLocalStateCleared();
      results[failure] = {
        error,
        revokes: revokeCalls().length,
        requests: calls.length,
        output,
        warnings: warnings.length,
        warningLines: warnings.join("\n").trim().split("\n").length,
        hasText: warnings.join("\n").includes(WARNING),
      };
    }

    const expected = {
      error: null,
      revokes: 1,
      requests: 1,
      output: ["Logged out from user@example.com"],
      warnings: 1,
      warningLines: 1,
      hasText: true,
    };
    expect(results).toEqual(
      Object.fromEntries(Object.keys(failures).map((failure) => [failure, expected]))
    );
    expect(abortedByLimit).toBe(true);
  });

  test("[358.3] makes no revoke call when no credentials file exists", async () => {
    fs.unlinkSync(credentialsPath());

    expect(await runCommand(Logout)).toBeNull();

    expect(output).toEqual(["Not logged in."]);
    expect(calls).toEqual([]);
  });

  test("[358.4] sends the stored token only in the Authorization header of the revoke request", async () => {
    mockPlatform(async () => json(500, { message: "Server error" }));

    expect(await runCommand(Logout)).toBeNull();

    expect(calls).toHaveLength(1);
    expect(revokeCalls()).toHaveLength(1);
    const { url, headers, body } = calls[0];
    const { Authorization, ...otherHeaders } = headers;
    expect(Authorization).toBe("Bearer token-1");
    expect(JSON.stringify(otherHeaders)).not.toContain("token-1");
    expect(url).not.toContain("token-1");
    expect(body).not.toContain("token-1");
    expect(warnings).toHaveLength(1);
    expect([...output, ...warnings].join("\n")).not.toContain("token-1");
  });

  test("[358.5] revokes the stored token and not APSO_TOKEN", async () => {
    process.env.APSO_TOKEN = "tok-ci";

    expect(await runCommand(Logout)).toBeNull();

    expect(revokeCalls()).toHaveLength(1);
    expect(revokeCalls()[0].headers.Authorization).toBe("Bearer token-1");
    expect(JSON.stringify(calls)).not.toContain("tok-ci");
    expect(fs.existsSync(credentialsPath())).toBe(false);
  });

  test("[358.6] rejects the old token after logout", async () => {
    let revoked = false;
    const answers: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const route = `${req.method} ${req.url}`;
        const bearerOk = !revoked && req.headers.authorization === "Bearer token-1";
        const refreshOk = !revoked && body.includes('"refreshToken":"token-1"');
        const routes: Record<string, { ok: boolean; answer: unknown }> = {
          [`POST ${REVOKE_PATH}`]: { ok: bearerOk, answer: { success: true } },
          "GET /api/auth/me": {
            ok: bearerOk,
            answer: { id: "user-1", email: "user@example.com" },
          },
          "POST /api/auth/cli/refresh": {
            ok: refreshOk,
            answer: { accessToken: "token-1", expiresIn: 3600 },
          },
        };
        const match = routes[route];
        const status = match ? (match.ok ? 200 : 401) : 404;
        const answer = match?.ok ? match.answer : { error: "Refused" };
        if (route === `POST ${REVOKE_PATH}` && bearerOk) revoked = true;
        answers.push(`${route} ${status}`);
        res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });

    try {
      global.fetch = realFetch;
      const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      process.env.APSO_API_URL = apiUrl;
      const before = await fetch(`${apiUrl}/api/auth/me`, {
        headers: { Authorization: "Bearer token-1" },
      });
      expect(before.status).toBe(200);
      await before.text();

      expect(await runCommand(Logout)).toBeNull();
      const error = await runCommand(Login, ["--token", "token-1"]);

      expect(error?.message).toContain("Invalid token");
      expect(warnings).toEqual([]);
      expect(answers).toEqual([
        "GET /api/auth/me 200",
        `POST ${REVOKE_PATH} 200`,
        "GET /api/auth/me 401",
        "POST /api/auth/cli/refresh 401",
      ]);
      expect(fs.existsSync(credentialsPath())).toBe(false);
    } finally {
      await new Promise((resolve) => {
        server.close(resolve);
      });
    }
  });

  test("[358.7] sends the revoke request without a refresh when the stored token is near its expiry", async () => {
    signIn(new Date(Date.now() + 60_000).toISOString());

    expect(await runCommand(Logout)).toBeNull();

    expect(calls.filter((c) => c.url.includes("/api/auth/cli/refresh"))).toEqual([]);
    expect(revokeCalls()).toHaveLength(1);
    expect(fs.existsSync(credentialsPath())).toBe(false);
  });

  test("[358.8] makes no revoke call when APSO_TOKEN is the only credential", async () => {
    fs.unlinkSync(credentialsPath());
    process.env.APSO_TOKEN = "tok-ci";

    expect(await runCommand(Logout)).toBeNull();

    expect(output).toEqual(["Not logged in."]);
    expect(calls).toEqual([]);
  });
});
