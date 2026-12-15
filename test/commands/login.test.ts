import { expect, jest, afterEach } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import { selectWorkspaceAfterLogin } from "../../src/commands/login";
import { globalConfig } from "../../src/lib/config";
import { workspacesApi } from "../../src/lib/api/services";
import type { Workspace } from "../../src/lib/api/types";

const wsAlpha: Workspace = {
  id: "1",
  slug: "alpha-slug",
  name: "Alpha Team",
  type: "company",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const wsBeta: Workspace = {
  id: "2",
  slug: "beta-slug",
  name: "Beta Studio",
  type: "company",
  createdAt: "2026-01-02T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
};

const noop = () => {
  // no-op
};

describe("selectWorkspaceAfterLogin", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("auto-selects when the user has exactly one workspace", async () => {
    const clearSpy = jest
      .spyOn(globalConfig, "clearActiveWorkspace")
      .mockImplementation(noop);
    const writeSpy = jest
      .spyOn(globalConfig, "write")
      .mockImplementation(noop);
    jest.spyOn(workspacesApi, "list").mockResolvedValue([wsAlpha]);

    const logs: string[] = [];
    const result = await selectWorkspaceAfterLogin({
      log: (msg = "") => logs.push(msg),
      error: (msg: string) => {
        throw new Error(msg);
      },
      interactive: false,
    });

    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).toHaveBeenCalledWith({
      activeWorkspaceId: "1",
      activeWorkspaceSlug: "alpha-slug",
      activeWorkspaceName: "Alpha Team",
    });
    expect(result.selected).toEqual(wsAlpha);
    expect(logs.join("\n")).toContain("Active workspace: Alpha Team (alpha-slug)");
  });

  test("prompts to pick a workspace in interactive mode when multiple workspaces exist", async () => {
    const clearSpy = jest
      .spyOn(globalConfig, "clearActiveWorkspace")
      .mockImplementation(noop);
    const writeSpy = jest
      .spyOn(globalConfig, "write")
      .mockImplementation(noop);
    jest.spyOn(workspacesApi, "list").mockResolvedValue([wsAlpha, wsBeta]);

    const promptWorkspace = jest.fn(async () => wsBeta);
    const logs: string[] = [];
    const result = await selectWorkspaceAfterLogin({
      log: (msg = "") => logs.push(msg),
      error: (msg: string) => {
        throw new Error(msg);
      },
      interactive: true,
      promptWorkspace,
    });

    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(promptWorkspace).toHaveBeenCalledWith([wsAlpha, wsBeta]);
    expect(writeSpy).toHaveBeenCalledWith({
      activeWorkspaceId: "2",
      activeWorkspaceSlug: "beta-slug",
      activeWorkspaceName: "Beta Studio",
    });
    expect(result.selected).toEqual(wsBeta);
  });

  test("does not auto-select in non-interactive mode when multiple workspaces exist", async () => {
    const clearSpy = jest
      .spyOn(globalConfig, "clearActiveWorkspace")
      .mockImplementation(noop);
    const writeSpy = jest
      .spyOn(globalConfig, "write")
      .mockImplementation(noop);
    jest.spyOn(workspacesApi, "list").mockResolvedValue([wsAlpha, wsBeta]);

    const promptWorkspace = jest.fn(async () => wsAlpha);
    const logs: string[] = [];
    const result = await selectWorkspaceAfterLogin({
      log: (msg = "") => logs.push(msg),
      error: (msg: string) => {
        throw new Error(msg);
      },
      interactive: false,
      promptWorkspace,
    });

    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(promptWorkspace).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
    expect(result.selected).toBeUndefined();

    const output = logs.join("\n");
    expect(output).toContain("Alpha Team (alpha-slug)");
    expect(output).toContain("Beta Studio (beta-slug)");
    expect(output).toContain("No workspace selected");
    expect(output).toContain("apso use <slug>");
  });

  test("selects workspace chosen in browser callback or --workspace flag", async () => {
    jest
      .spyOn(globalConfig, "clearActiveWorkspace")
      .mockImplementation(noop);
    const writeSpy = jest
      .spyOn(globalConfig, "write")
      .mockImplementation(noop);
    jest.spyOn(workspacesApi, "list").mockResolvedValue([wsAlpha, wsBeta]);

    const result = await selectWorkspaceAfterLogin({
      log: noop,
      error: (msg: string) => {
        throw new Error(msg);
      },
      requestedWorkspace: "beta-slug",
      interactive: false,
    });

    expect(writeSpy).toHaveBeenCalledWith({
      activeWorkspaceId: "2",
      activeWorkspaceSlug: "beta-slug",
      activeWorkspaceName: "Beta Studio",
    });
    expect(result.selected).toEqual(wsBeta);
  });

  test("errors when explicit --workspace flag does not match any workspace", async () => {
    jest
      .spyOn(globalConfig, "clearActiveWorkspace")
      .mockImplementation(noop);
    const writeSpy = jest
      .spyOn(globalConfig, "write")
      .mockImplementation(noop);
    jest.spyOn(workspacesApi, "list").mockResolvedValue([wsAlpha, wsBeta]);

    await expect(
      selectWorkspaceAfterLogin({
        log: noop,
        error: (msg: string) => {
          throw new Error(msg);
        },
        requestedWorkspace: "does-not-exist",
        strictRequestedWorkspace: true,
        interactive: false,
      })
    ).rejects.toThrow(/Workspace not found: does-not-exist/);

    expect(writeSpy).not.toHaveBeenCalled();
  });

  test("guides user to onboarding URL when account has no workspaces", async () => {
    jest
      .spyOn(globalConfig, "clearActiveWorkspace")
      .mockImplementation(noop);
    jest.spyOn(globalConfig, "read").mockReturnValue({
      apiUrl: "https://app.apso.cloud",
      webUrl: "https://app.apso.cloud",
      verbose: false,
      noColor: false,
      telemetryDisabled: false,
      telemetryNoticeShown: true,
    });
    const writeSpy = jest
      .spyOn(globalConfig, "write")
      .mockImplementation(noop);
    jest.spyOn(workspacesApi, "list").mockResolvedValue([]);

    const openUrl = jest.fn(async () => {
      // no-op
    });
    const logs: string[] = [];
    const result = await selectWorkspaceAfterLogin({
      log: (msg = "") => logs.push(msg),
      error: (msg: string) => {
        throw new Error(msg);
      },
      openOnboardingInBrowser: true,
      openUrl,
    });

    expect(writeSpy).not.toHaveBeenCalled();
    expect(openUrl).toHaveBeenCalledWith(
      "https://app.apso.cloud/onboarding/workspace"
    );
    expect(result.selected).toBeUndefined();
    expect(logs.join("\n")).toContain("/onboarding/workspace");
  });
});

describe("MCP deploy_api messaging", () => {
  test("describes deployment as pushing to GitHub and deploying to Apso Cloud without AWS details", () => {
    const servePath = path.resolve(
      __dirname,
      "../../src/commands/mcp/serve.ts"
    );
    const src = fs.readFileSync(servePath, "utf8");
    const deployStart = src.indexOf('server.tool(\n      "deploy_api"');
    const deployEnd = src.indexOf('server.tool(\n      "diagnose"');
    expect(deployStart).toBeGreaterThan(-1);
    expect(deployEnd).toBeGreaterThan(deployStart);

    const deploySection = src.slice(deployStart, deployEnd);
    expect(deploySection).toContain("Apso Cloud");
    expect(deploySection).toContain("GitHub");
    expect(deploySection).not.toMatch(/\bAWS\b/);
    expect(deploySection).not.toMatch(/\bLambda\b/);
    expect(deploySection).not.toMatch(/\bRDS\b/);
    expect(deploySection).not.toContain("API Gateway");
  });
});
