import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { exec } from "child_process";
import * as os from "os";
import * as path from "path";

const mockCreds = {
  tokens: {
    accessToken: "token-1",
    refreshToken: "refresh-1",
    expiresAt: "2099-01-01T00:00:00.000Z",
    tokenType: "Bearer",
  },
  user: { id: "user-1", email: "user@example.com" },
};

const mockLink = {
  workspaceId: "42",
  workspaceSlug: "932b7e38",
  serviceId: "100",
  serviceSlug: "cli-audit-ts",
  linkedAt: "2026-01-01T00:00:00.000Z",
};

jest.mock("../../src/lib/config", () => ({
  globalConfig: {
    read: () => ({
      apiUrl: "https://api.test",
      webUrl: "https://app.test",
    }),
  },
  credentials: {
    isValid: () => true,
    read: () => mockCreds,
    write: jest.fn(),
    clear: jest.fn(),
    needsRefresh: () => false,
  },
  projectLink: {
    read: () => mockLink,
  },
}));
jest.mock("../../src/lib/telemetry/telemetry");
jest.mock("child_process", () => ({
  exec: jest.fn(),
}));

import Open from "../../src/commands/open";

type FetchCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
};

const realFetch = global.fetch;
const execMock = exec as unknown as jest.Mock;
const root = path.resolve(__dirname, "../..");

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function expectedOpenCommand(url: string): string {
  switch (os.platform()) {
    case "darwin":
      return `open "${url}"`;
    case "win32":
      return `start "" "${url}"`;
    default:
      return `xdg-open "${url}"`;
  }
}

function stubFetch(handler: (url: string) => Response): FetchCall[] {
  const calls: FetchCall[] = [];
  global.fetch = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = { ...(init?.headers as Record<string, string> | undefined) };
    calls.push({ url, method: String(init?.method ?? "GET"), headers });
    return handler(url);
  }) as unknown as typeof fetch;
  return calls;
}

describe("apso open --endpoint (#354)", () => {
  const savedWorkspaceId = process.env.APSO_WORKSPACE_ID;

  beforeEach(() => {
    delete process.env.APSO_WORKSPACE_ID;
    jest.clearAllMocks();
  });

  afterEach(() => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
    if (savedWorkspaceId === undefined) {
      delete process.env.APSO_WORKSPACE_ID;
    } else {
      process.env.APSO_WORKSPACE_ID = savedWorkspaceId;
    }
  });

  it("[354.1] sends link.workspaceId in X-Workspace-Id for the production endpoint", async () => {
    const logSpy = jest.spyOn(Open.prototype, "log").mockImplementation(() => {
      // Suppress stdout in tests.
    });
    const calls = stubFetch((url) => {
      if (url === "https://api.test/api/services") {
        return json(200, {
          data: [
            {
              id: 100,
              slug: "cli-audit-ts",
              name: "cli-audit-ts",
              base_url: "https://prod.example.com", // eslint-disable-line camelcase
            },
          ],
        });
      }

      return json(404, { message: `Unexpected URL: ${url}` });
    });

    await Open.run(["--endpoint"], root);

    const servicesCalls = calls.filter(
      (c) => c.method === "GET" && c.url === "https://api.test/api/services"
    );
    expect(servicesCalls).toHaveLength(1);
    expect(servicesCalls[0].headers["X-Workspace-Id"]).toBe("42");
    expect(logSpy).toHaveBeenCalledWith("Opening endpoint: https://prod.example.com");
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(execMock.mock.calls[0][0]).toBe(
      expectedOpenCommand("https://prod.example.com")
    );
  });

  it("[354.2] sends link.workspaceId in X-Workspace-Id for the staging endpoint", async () => {
    const logSpy = jest.spyOn(Open.prototype, "log").mockImplementation(() => {
      // Suppress stdout in tests.
    });
    const calls = stubFetch((url) => {
      if (url === "https://api.test/api/services") {
        return json(200, {
          data: [
            {
              id: 100,
              slug: "cli-audit-ts",
              name: "cli-audit-ts",
            },
          ],
        });
      }

      if (url === "https://api.test/api/services/100/deployments") {
        return json(200, {
          data: [
            {
              id: 200,
              environment_type: "staging", // eslint-disable-line camelcase
              deployment_url: "https://staging.example.com", // eslint-disable-line camelcase
            },
          ],
        });
      }

      return json(404, { message: `Unexpected URL: ${url}` });
    });

    await Open.run(["--endpoint", "--env", "staging"], root);

    const servicesCalls = calls.filter(
      (c) => c.method === "GET" && c.url === "https://api.test/api/services"
    );
    const deploymentCalls = calls.filter(
      (c) =>
        c.method === "GET" &&
        c.url === "https://api.test/api/services/100/deployments"
    );
    expect(servicesCalls).toHaveLength(1);
    expect(servicesCalls[0].headers["X-Workspace-Id"]).toBe("42");
    expect(deploymentCalls).toHaveLength(1);
    expect(deploymentCalls[0].headers["X-Workspace-Id"]).toBe("42");
    expect(logSpy).toHaveBeenCalledWith("Opening endpoint: https://staging.example.com");
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(execMock.mock.calls[0][0]).toBe(
      expectedOpenCommand("https://staging.example.com")
    );
  });

  it("[354.3] prints the deploy-first message and exits 2 when the service has no production endpoint", async () => {
    const calls = stubFetch((url) => {
      if (url === "https://api.test/api/services") {
        return json(200, {
          data: [
            {
              id: 100,
              slug: "cli-audit-ts",
              name: "cli-audit-ts",
            },
          ],
        });
      }

      return json(404, { message: `Unexpected URL: ${url}` });
    });

    let caught: (Error & { oclif?: { exit?: number } }) | undefined;
    try {
      await Open.run(["--endpoint"], root);
    } catch (error) {
      caught = error as Error & { oclif?: { exit?: number } };
    }

    const servicesCalls = calls.filter(
      (c) => c.method === "GET" && c.url === "https://api.test/api/services"
    );
    expect(servicesCalls).toHaveLength(1);
    expect(servicesCalls[0].headers["X-Workspace-Id"]).toBe("42");
    expect(caught).toBeDefined();
    expect(caught?.oclif?.exit).toBe(2);
    expect(caught?.message).toBe(
      "Service has no production endpoint. Deploy first with 'apso deploy --env production'."
    );
    expect(execMock).not.toHaveBeenCalled();
  });
});
