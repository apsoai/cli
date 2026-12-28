import {
  expect,
  jest,
  afterEach,
  beforeEach,
  describe,
  test,
} from "@jest/globals";
import * as path from "path";
import GithubConnect from "../../../src/commands/github/connect";
import { githubApi } from "../../../src/lib/api/services";
import { credentials, projectLink } from "../../../src/lib/config";
import * as authFlow from "../../../src/lib/github/auth-flow";
import * as telemetry from "../../../src/lib/telemetry/telemetry";

const root = path.resolve(__dirname, "../../..");

const noop = () => {
  /* no-op */
};
const asyncNoop = async () => {
  /* no-op */
};

describe("apso github connect", () => {
  let logs: string[];

  beforeEach(() => {
    logs = [];
    jest.clearAllMocks();
    jest
      .spyOn(GithubConnect.prototype, "log")
      .mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
    jest.spyOn(credentials, "isValid").mockReturnValue(true);
    jest.spyOn(projectLink, "read").mockReturnValue({
      workspaceId: "1",
      workspaceSlug: "mavric",
      serviceId: "76",
      serviceSlug: "8e249e75",
      linkedAt: "2026-12-28T00:00:00.000Z",
    });
    jest.spyOn(telemetry, "captureException").mockImplementation(noop);
    jest.spyOn(telemetry, "capturePostHogException").mockImplementation(noop);
    jest.spyOn(telemetry, "track").mockImplementation(noop);
    jest.spyOn(telemetry, "shutdownTelemetry").mockImplementation(asyncNoop);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("exits early with --force hint when already connected and --force is not passed", async () => {
    jest.spyOn(githubApi, "getConnection").mockResolvedValue({
      connected: true,
      connectionId: "conn-1",
      login: "cultron",
    });
    const ensureSpy = jest.spyOn(authFlow, "ensureGithubConnection");

    await GithubConnect.run([], root);

    expect(ensureSpy).not.toHaveBeenCalled();
    expect(logs.join("\n")).toContain(
      "GitHub is already connected as cultron."
    );
    expect(logs.join("\n")).toContain("apso github connect --force");
  });

  test("re-authorizes through Apso when --force and --repo are passed", async () => {
    jest.spyOn(githubApi, "getConnection").mockResolvedValue({
      connected: true,
      connectionId: "conn-1",
      login: "cultron",
    });
    const ensureSpy = jest
      .spyOn(authFlow, "ensureGithubConnection")
      .mockResolvedValue({
        connected: true,
        connectionId: "conn-2",
        login: "cultron",
      });

    await GithubConnect.run(
      ["--force", "--repo", "mavric/sales-factory-api"],
      root
    );

    expect(ensureSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "1",
        workspaceSlug: "mavric",
        serviceId: "76",
        force: true,
        repoFullName: "mavric/sales-factory-api",
      })
    );
    expect(logs.join("\n")).toContain("Connected to GitHub as cultron.");
    expect(logs.join("\n")).toContain(
      "Verified access to mavric/sales-factory-api."
    );
  });
});
