import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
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

const mockProjectLinkRead = jest.fn<() => typeof mockLink | null>(() => mockLink);

jest.mock("../../../src/lib/config", () => ({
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
    read: () => mockProjectLinkRead(),
  },
}));
jest.mock("../../../src/lib/telemetry/telemetry");

import EnvList from "../../../src/commands/env/list";
import type { Environment } from "../../../src/lib/api/services";

type FetchCall = {
  url: string;
  method: string;
};

type DeploymentRow = {
  id: number;
  environment_type: string; // eslint-disable-line camelcase
  deployment_status: string; // eslint-disable-line camelcase
  build_status: string; // eslint-disable-line camelcase
  deployment_url: string; // eslint-disable-line camelcase
};

const realFetch = global.fetch;
const root = path.resolve(__dirname, "../../..");

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubDeployments(deployments: DeploymentRow[]): FetchCall[] {
  const calls: FetchCall[] = [];
  global.fetch = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: String(init?.method ?? "GET") });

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
      return json(200, { data: deployments });
    }

    return json(404, { message: `Unexpected URL: ${url}` });
  }) as unknown as typeof fetch;
  return calls;
}

function textEnvironmentRows(lines: string[]): string[] {
  return lines.filter((line) => !line.includes("No staging environment."));
}

async function runBothFormats(): Promise<{
  jsonRows: Environment[];
  textLines: string[];
}> {
  const logSpy = jest.spyOn(EnvList.prototype, "log").mockImplementation(() => {
    // Suppress stdout in tests.
  });

  await EnvList.run(["--json"], root);
  expect(logSpy).toHaveBeenCalledTimes(1);
  const jsonRows = JSON.parse(String(logSpy.mock.calls[0][0])) as Environment[];

  logSpy.mockClear();
  await EnvList.run([], root);
  const textLines = logSpy.mock.calls.map((call) => String(call[0]));

  return { jsonRows, textLines };
}

describe("apso env list (#355)", () => {
  const savedWorkspaceId = process.env.APSO_WORKSPACE_ID;

  beforeEach(() => {
    delete process.env.APSO_WORKSPACE_ID;
    jest.clearAllMocks();
    mockProjectLinkRead.mockReturnValue(mockLink);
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

  it("[355.1] includes the production row in JSON when no deployment rows exist", async () => {
    stubDeployments([]);

    const { jsonRows, textLines } = await runBothFormats();
    const envRows = textEnvironmentRows(textLines);

    expect(jsonRows).toEqual([
      { id: "", environment: "production", status: "not deployed yet" },
    ]);
    expect(envRows).toEqual(["production  not deployed yet      -"]);
    expect(textLines).toContain(
      "\nNo staging environment. Add one with 'apso env add staging'."
    );
    expect(jsonRows.map((row) => row.environment)).toEqual(
      envRows.map((row) => row.trim().split(/\s+/)[0])
    );
  });

  it("[355.2] returns the same production and staging rows in JSON and text", async () => {
    stubDeployments([
      {
        id: 1,
        environment_type: "production", // eslint-disable-line camelcase
        deployment_status: "active", // eslint-disable-line camelcase
        build_status: "Ready", // eslint-disable-line camelcase
        deployment_url: "https://p.example.com", // eslint-disable-line camelcase
      },
      {
        id: 2,
        environment_type: "staging", // eslint-disable-line camelcase
        deployment_status: "deploying", // eslint-disable-line camelcase
        build_status: "Building", // eslint-disable-line camelcase
        deployment_url: "https://s.example.com", // eslint-disable-line camelcase
      },
    ]);

    const { jsonRows, textLines } = await runBothFormats();
    const envRows = textEnvironmentRows(textLines);

    expect(jsonRows).toEqual([
      {
        id: "1",
        environment: "production",
        status: "active",
        buildStatus: "Ready",
        url: "https://p.example.com",
      },
      {
        id: "2",
        environment: "staging",
        status: "deploying",
        buildStatus: "Building",
        url: "https://s.example.com",
      },
    ]);
    expect(envRows).toEqual([
      "production  Ready                 https://p.example.com",
      "staging     Building              https://s.example.com",
    ]);
    expect(textLines.join("\n")).not.toContain("No staging environment.");
    expect(jsonRows.map((row) => row.environment)).toEqual(
      envRows.map((row) => row.trim().split(/\s+/)[0])
    );
  });

  it("[355.3] includes the production row in JSON when only staging exists", async () => {
    stubDeployments([
      {
        id: 2,
        environment_type: "staging", // eslint-disable-line camelcase
        deployment_status: "active", // eslint-disable-line camelcase
        build_status: "Ready", // eslint-disable-line camelcase
        deployment_url: "https://s.example.com", // eslint-disable-line camelcase
      },
    ]);

    const { jsonRows, textLines } = await runBothFormats();
    const envRows = textEnvironmentRows(textLines);

    expect(jsonRows).toEqual([
      { id: "", environment: "production", status: "not deployed yet" },
      {
        id: "2",
        environment: "staging",
        status: "active",
        buildStatus: "Ready",
        url: "https://s.example.com",
      },
    ]);
    expect(envRows).toEqual([
      "production  not deployed yet      -",
      "staging     Ready                 https://s.example.com",
    ]);
    expect(textLines.join("\n")).not.toContain("No staging environment.");
    expect(jsonRows.map((row) => row.environment)).toEqual(
      envRows.map((row) => row.trim().split(/\s+/)[0])
    );
  });

  it("[355.4] exits with an error when the project is not linked", async () => {
    mockProjectLinkRead.mockReturnValue(null);
    const calls = stubDeployments([]);

    let caught: (Error & { oclif?: { exit?: number } }) | undefined;
    try {
      await EnvList.run(["--json"], root);
    } catch (error) {
      caught = error as Error & { oclif?: { exit?: number } };
    }

    expect(caught).toBeDefined();
    expect(caught?.oclif?.exit).toBe(2);
    expect(caught?.message).toBe("Project not linked. Run 'apso link' first.");
    expect(calls).toHaveLength(0);
  });

  it("[355.5] preserves API row order when staging appears before production", async () => {
    stubDeployments([
      {
        id: 2,
        environment_type: "staging", // eslint-disable-line camelcase
        deployment_status: "active", // eslint-disable-line camelcase
        build_status: "Ready", // eslint-disable-line camelcase
        deployment_url: "https://s.example.com", // eslint-disable-line camelcase
      },
      {
        id: 1,
        environment_type: "production", // eslint-disable-line camelcase
        deployment_status: "active", // eslint-disable-line camelcase
        build_status: "Ready", // eslint-disable-line camelcase
        deployment_url: "https://p.example.com", // eslint-disable-line camelcase
      },
    ]);

    const { jsonRows, textLines } = await runBothFormats();
    const envRows = textEnvironmentRows(textLines);

    expect(jsonRows).toEqual([
      {
        id: "2",
        environment: "staging",
        status: "active",
        buildStatus: "Ready",
        url: "https://s.example.com",
      },
      {
        id: "1",
        environment: "production",
        status: "active",
        buildStatus: "Ready",
        url: "https://p.example.com",
      },
    ]);
    expect(envRows).toEqual([
      "staging     Ready                 https://s.example.com",
      "production  Ready                 https://p.example.com",
    ]);
    expect(textLines.join("\n")).not.toContain("No staging environment.");
    expect(jsonRows.map((row) => row.environment)).toEqual(
      envRows.map((row) => row.trim().split(/\s+/)[0])
    );
  });
});
