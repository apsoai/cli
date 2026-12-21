import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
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

import Status from "../../src/commands/status";
import Logs from "../../src/commands/logs";

const realFetch = global.fetch;
const root = path.resolve(__dirname, "../..");
const notDeployedMessage =
  "Service is not deployed yet. Run 'apso deploy' to deploy it.";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubFetch(handler: (url: string) => Response): void {
  global.fetch = jest.fn(async (input: string | URL | Request) => {
    const url = String(input);
    return handler(url);
  }) as unknown as typeof fetch;
}

function mockServiceResponses(
  buildStatus: string,
  includeGithubConnections = false
): void {
  const service = {
    id: 100,
    slug: "cli-audit-ts",
    name: "cli-audit-ts",
    build_status: buildStatus, // eslint-disable-line camelcase
  };
  stubFetch((url) => {
    if (url === "https://api.test/api/services") {
      return json(200, { data: [service] });
    }

    if (url === "https://api.test/api/services/100") {
      return json(200, service);
    }

    if (
      includeGithubConnections &&
      url === "https://api.test/api/github/connections"
    ) {
      return json(200, { connectionStatuses: [] });
    }

    return json(404, { message: `Unexpected URL: ${url}` });
  });
}

function loggedLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => String(call[0] ?? ""));
}

describe("apso status and apso logs (#357)", () => {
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

  it('[357.1] reports an undeployed service in apso status when build_status is "new"', async () => {
    const logSpy = jest.spyOn(Status.prototype, "log").mockImplementation(() => {
      // Suppress stdout in tests.
    });
    mockServiceResponses("new", true);

    await Status.run([], root);

    const lines = loggedLines(logSpy);
    expect(lines).toContain(`\n${notDeployedMessage}`);
    expect(lines.some((line) => line.includes("Latest build:"))).toBe(false);
    expect(lines.some((line) => line.includes("  Status: pending"))).toBe(false);
  });

  it('[357.2] reports an undeployed service in apso logs when build_status is "new"', async () => {
    const logSpy = jest.spyOn(Logs.prototype, "log").mockImplementation(() => {
      // Suppress stdout in tests.
    });
    mockServiceResponses("new");

    await Logs.run([], root);

    const lines = loggedLines(logSpy);
    expect(lines).toContain(notDeployedMessage);
    expect(lines.some((line) => line.includes("Build: 100"))).toBe(false);
    expect(
      lines.some((line) =>
        line.includes("Build is still in progress. Try again when it completes.")
      )
    ).toBe(false);
  });

  it("[357.3] reports an undeployed service in apso status and apso logs when build_status is empty", async () => {
    const statusLogSpy = jest
      .spyOn(Status.prototype, "log")
      .mockImplementation(() => {
        // Suppress stdout in tests.
      });
    const logsLogSpy = jest
      .spyOn(Logs.prototype, "log")
      .mockImplementation(() => {
        // Suppress stdout in tests.
      });
    mockServiceResponses("", true);

    await Status.run([], root);

    const statusLines = loggedLines(statusLogSpy);
    expect(statusLines).toContain(`\n${notDeployedMessage}`);
    expect(statusLines.some((line) => line.includes("Latest build:"))).toBe(
      false
    );

    await Logs.run([], root);

    const logLines = loggedLines(logsLogSpy);
    expect(logLines).toContain(notDeployedMessage);
    expect(
      logLines.some((line) =>
        line.includes("Build is still in progress. Try again when it completes.")
      )
    ).toBe(false);
  });

  it('[357.4] reports an undeployed service in apso logs with a build id when build_status is "new"', async () => {
    const logSpy = jest.spyOn(Logs.prototype, "log").mockImplementation(() => {
      // Suppress stdout in tests.
    });
    stubFetch((url) => {
      if (url === "https://api.test/api/services/100") {
        return json(200, {
          id: 100,
          slug: "cli-audit-ts",
          name: "cli-audit-ts",
          build_status: "new", // eslint-disable-line camelcase
        });
      }

      return json(404, { message: `Unexpected URL: ${url}` });
    });

    await Logs.run(["100"], root);

    const lines = loggedLines(logSpy);
    expect(lines).toContain(notDeployedMessage);
    expect(lines.some((line) => line.includes("Build: 100"))).toBe(false);
    expect(
      lines.some((line) =>
        line.includes("Build is still in progress. Try again when it completes.")
      )
    ).toBe(false);
  });

  it("[357.5] shows build progress text in apso logs for an active build", async () => {
    const logSpy = jest.spyOn(Logs.prototype, "log").mockImplementation(() => {
      // Suppress stdout in tests.
    });
    mockServiceResponses("TriggeringCodeBuild");

    await Logs.run([], root);

    const lines = loggedLines(logSpy);
    expect(lines).toContain("Build: 100");
    expect(lines).toContain("Status: building");
    expect(lines).toContain("No logs available.");
    expect(lines).toContain(
      "Build is still in progress. Try again when it completes."
    );
    expect(lines.some((line) => line.includes(notDeployedMessage))).toBe(false);
  });

  it("[357.6] shows latest build details in apso status for a deployed service", async () => {
    const logSpy = jest.spyOn(Status.prototype, "log").mockImplementation(() => {
      // Suppress stdout in tests.
    });
    mockServiceResponses("Ready", true);

    await Status.run([], root);

    const lines = loggedLines(logSpy);
    expect(lines).toContain("Latest build:");
    expect(lines).toContain("  ID: 100");
    expect(lines).toContain("  Status: success");
    expect(lines.some((line) => line.includes(notDeployedMessage))).toBe(false);
  });
});
