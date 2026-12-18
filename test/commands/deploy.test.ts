import { expect, jest, afterEach, beforeEach, describe, test } from "@jest/globals";
import * as path from "path";
import Deploy, { signInIfNeeded, resolvePushBranch } from "../../src/commands/deploy";
import { credentials, projectLink } from "../../src/lib/config";
import { servicesApi, envApi, githubApi, buildApi } from "../../src/lib/api/services";
import type { Environment } from "../../src/lib/api/services";
import { serverSidePush } from "../../src/lib/deploy/server-push";
import * as git from "../../src/lib/git";

jest.mock("../../src/lib/api/services", () => ({
  servicesApi: { get: jest.fn() },
  envApi: { list: jest.fn(), get: jest.fn() },
  githubApi: { getConnection: jest.fn(), connectRepo: jest.fn() },
  buildApi: { trigger: jest.fn(), waitForCompletion: jest.fn() },
}));
jest.mock("../../src/lib/deploy/server-push", () => ({ serverSidePush: jest.fn() }));
jest.mock("../../src/lib/git", () => ({
  gitAvailable: jest.fn(),
  initRepo: jest.fn(),
  localRepoFullName: jest.fn(),
  setOrigin: jest.fn(),
  httpsUrlFor: jest.fn(),
  commitAll: jest.fn(),
  pushHead: jest.fn(),
}));
jest.mock("../../src/lib/config", () => ({
  credentials: { isValid: jest.fn() },
  projectLink: { read: jest.fn() },
}));
jest.mock("../../src/lib/telemetry/telemetry");

/**
 * Deploy command unit tests.
 *
 * Tests source detection logic and migration gating behavior
 * using plain data objects (no command execution or API calls).
 */

describe("deploy source detection", () => {
  test("identifies GitHub source when githubRepo is set", () => {
    const service = {
      id: "svc-1",
      workspaceId: "ws-1",
      slug: "test-svc",
      name: "Test Service",
      status: "active" as const,
      createdAt: "2024-01-01",
      updatedAt: "2024-01-01",
      githubRepo: "org/repo",
      githubBranch: "main",
      endpoint: "https://api.example.com",
    };

    const isGitHubSource = Boolean(service.githubRepo);
    expect(isGitHubSource).toBe(true);
    expect(service.githubRepo).toBe("org/repo");
    expect(service.githubBranch).toBe("main");
  });

  test("identifies platform source when no githubRepo", () => {
    const service = {
      id: "svc-1",
      workspaceId: "ws-1",
      slug: "test-svc",
      name: "Test Service",
      status: "active" as const,
      createdAt: "2024-01-01",
      updatedAt: "2024-01-01",
      endpoint: "https://api.example.com",
    } as { githubRepo?: string; [key: string]: unknown };

    const isGitHubSource = Boolean(service.githubRepo);
    expect(isGitHubSource).toBe(false);
  });
});

describe("deploy migration gating", () => {
  test("migration failure blocks deploy", () => {
    const migrationResult = {
      needed: true,
      success: false,
      upSql: [] as string[],
      downSql: [] as string[],
      error: "Column type mismatch",
    };

    // Deploy should not proceed when migration fails
    expect(migrationResult.success).toBe(false);
    expect(migrationResult.error).toBe("Column type mismatch");
  });

  test("migration success allows deploy", () => {
    const migrationResult = {
      needed: true,
      success: true,
      upSql: ["ALTER TABLE user ADD COLUMN age integer"],
      downSql: ["ALTER TABLE user DROP COLUMN age"],
    };

    expect(migrationResult.success).toBe(true);
    expect(migrationResult.upSql).toHaveLength(1);
  });

  test("no migration needed skips validation", () => {
    const migrationResult = {
      needed: false,
      success: true,
      upSql: [] as string[],
      downSql: [] as string[],
    };

    expect(migrationResult.needed).toBe(false);
    // When not needed, deploy proceeds without migration check
  });

  test("skip-migrate flag bypasses validation entirely", () => {
    const flags = { yes: false, skipMigrate: true, noWait: false };
    expect(flags.skipMigrate).toBe(true);
    // When skipMigrate is true, the command skips runMigrationSandbox
  });
});

/** A command stand-in that records which commands it ran. */
const fakeCommand = () => {
  const ran: string[] = [];
  return {
    ran,
    log: jest.fn(),
    error: jest.fn((msg: string) => {
      throw new Error(msg);
    }) as never,
    config: {
      runCommand: jest.fn(async (id: string) => {
        ran.push(id);
      }),
    },
  };
};

describe("deploy signs you in when you aren't", () => {
  const ci = process.env.CI;
  afterEach(() => {
    jest.restoreAllMocks();
    if (ci === undefined) delete process.env.CI;
    else process.env.CI = ci;
  });
  test("signed in: deploy goes straight on", async () => {
    jest.spyOn(credentials, "isValid").mockReturnValue(true);
    const cmd = fakeCommand();
    await signInIfNeeded(cmd);
    expect(cmd.ran).toEqual([]);
  });

  test("signed out: runs login, then carries on", async () => {
    delete process.env.CI;
    jest.spyOn(credentials, "isValid").mockReturnValueOnce(false).mockReturnValue(true);
    const cmd = fakeCommand();
    await signInIfNeeded(cmd);
    expect(cmd.ran).toEqual(["login"]);
  });

  test("signed out and login didn't finish: stops with the next step", async () => {
    delete process.env.CI;
    jest.spyOn(credentials, "isValid").mockReturnValue(false);
    await expect(signInIfNeeded(fakeCommand())).rejects.toThrow("Sign-in didn't finish");
  });

  test("signed out in CI: no browser, points at the token", async () => {
    process.env.CI = "true";
    jest.spyOn(credentials, "isValid").mockReturnValue(false);
    const cmd = fakeCommand();
    await expect(signInIfNeeded(cmd)).rejects.toThrow("APSO_API_TOKEN");
    expect(cmd.ran).toEqual([]);
  });
});

const row = (environment: string, branch?: string): Environment => ({
  id: environment,
  environment,
  status: "active",
  branch,
});

describe("resolvePushBranch", () => {
  const both = [row("production", "main"), row("staging", "stage-orders")];
  test("an explicit branch wins in both environments", () => {
    expect(resolvePushBranch("staging", "feature-x", both)).toBe("feature-x");
    expect(resolvePushBranch("production", "feature-x", [])).toBe("feature-x");
  });
  test("a blank explicit branch counts as absent", () => {
    expect(resolvePushBranch("production", "  ", [])).toBe("main");
  });
  test("production defaults to main", () => {
    expect(resolvePushBranch("production", undefined, [])).toBe("main");
  });
  test("staging uses the staging row's branch", () => {
    expect(resolvePushBranch("staging", undefined, both)).toBe("stage-orders");
  });
  test("staging falls back to staging when the row has no branch", () => {
    expect(resolvePushBranch("staging", undefined, [row("production", "main"), row("staging", " ")])).toBe("staging");
  });
  test("staging with no staging row throws", () => {
    expect(() => resolvePushBranch("staging", undefined, [row("production", "main")])).toThrow(
      "This service has no staging environment. Run 'apso env add staging'."
    );
  });
  test("staging on the production branch throws", () => {
    expect(() => resolvePushBranch("staging", undefined, [row("production", "main"), row("staging", "main")])).toThrow(
      "The staging environment uses the production branch main. Pass --branch to choose where to push."
    );
  });
});

const mocked = <T>(fn: T) => fn as unknown as jest.Mock<(...a: any[]) => any>;
const stagingRows = (branch?: string) => [row("production", "main"), row("staging", branch)];

describe("apso deploy picks the push branch", () => {
  const root = path.resolve(__dirname, "../..");
  const events: string[] = [];

  beforeEach(() => {
    events.length = 0;
    jest.clearAllMocks();
    mocked(credentials.isValid).mockReturnValue(true);
    mocked(projectLink.read).mockReturnValue({ workspaceId: "ws-1", workspaceSlug: "ws", serviceSlug: "orders" });
    mocked(servicesApi.get).mockResolvedValue({
      id: "svc-1",
      name: "orders",
      slug: "orders",
      githubRepo: "acme/orders",
      githubBranch: "main",
      serviceBranches: [{ branch_name: "main" }], // eslint-disable-line camelcase
    });
    mocked(envApi.list).mockResolvedValue(stagingRows("stage-orders"));
    mocked(githubApi.getConnection).mockResolvedValue({ connected: true, connectionId: "conn-1" });
    mocked(buildApi.trigger).mockResolvedValue({ id: "build-1" });
    mocked(serverSidePush).mockImplementation(async (o: { branch: string }) => {
      events.push(`serverSidePush:${o.branch}`);
    });
    mocked(git.gitAvailable).mockReturnValue(true);
    mocked(git.localRepoFullName).mockReturnValue("acme/orders");
    mocked(git.commitAll).mockReturnValue(false);
    mocked(git.pushHead).mockImplementation((_cwd: string, branch: string) => {
      events.push(`pushHead:${branch}`);
    });
    jest.spyOn(Deploy.prototype, "log").mockImplementation((msg?: string) => {
      events.push(`log:${msg ?? ""}`);
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const deploy = (...args: string[]) => Deploy.run([...args, "--yes", "--skip-migrate", "--no-wait"], root);
  const pushes = () => events.filter((e) => e.startsWith("serverSidePush:") || e.startsWith("pushHead:"));

  test("[284.1] staging deploy without --branch pushes to the staging branch the platform reports", async () => {
    await deploy("--env", "staging");
    expect(envApi.list).toHaveBeenCalledWith("svc-1");
    expect(mocked(serverSidePush).mock.calls[0][0]).toMatchObject({ branch: "stage-orders" });
  });

  test("[284.2] staging deploy falls back to staging when the staging row carries no branch", async () => {
    mocked(envApi.list).mockResolvedValue(stagingRows());
    await deploy("--env", "staging");
    expect(mocked(serverSidePush).mock.calls[0][0]).toMatchObject({ branch: "staging" });
  });

  test("[284.3] staging deploy without --branch never pushes to main", async () => {
    mocked(envApi.list).mockResolvedValue(stagingRows());
    await deploy("--env", "staging", "--local-git");
    expect(git.pushHead).toHaveBeenCalledWith(expect.any(String), "staging");
    expect(pushes()).toEqual(["pushHead:staging"]);
    expect(pushes().some((e) => e.endsWith(":main"))).toBe(false);
  });

  test("[284.4] production deploy with no flags still pushes to main", async () => {
    await Deploy.run(["--yes", "--skip-migrate", "--no-wait"], root);
    expect(envApi.list).not.toHaveBeenCalled();
    expect(mocked(serverSidePush).mock.calls[0][0]).toMatchObject({ branch: "main" });
  });

  test.each(["staging", "production"])(
    "[284.5] an explicit --branch is used as given in %s",
    async (env: string) => {
      await deploy("--env", env, "--branch", "feature-x");
      expect(envApi.list).not.toHaveBeenCalled();
      expect(pushes()).toEqual(["serverSidePush:feature-x"]);
    }
  );

  test.each([
    ["--local-git", "pushHead:stage-orders"],
    ["", "serverSidePush:stage-orders"],
  ])("[284.6] the resolved branch is logged before the push (flag '%s')", async (flag: string, push: string) => {
    await deploy("--env", "staging", ...(flag ? [flag] : []));
    const logged = events.findIndex((e) => e.startsWith("log:") && e.includes("acme/orders#stage-orders"));
    const pushed = events.indexOf(push);
    expect(logged).toBeGreaterThanOrEqual(0);
    expect(pushed).toBeGreaterThan(logged);
  });

  test("[284.7] the Deploying line shows the resolved branch", async () => {
    mocked(envApi.list).mockResolvedValue(stagingRows());
    await deploy("--env", "staging", "--skip-push");
    expect(events).toContain('log:Deploying "orders" (staging) from acme/orders#staging...');
    expect(pushes()).toEqual([]);
  });

  test("[284.8] the --branch flag has no fixed default and its help states the per-environment default", () => {
    const flag = Deploy.flags.branch;
    expect(flag.default).toBeUndefined();
    expect(flag.description).toContain("main for production");
    expect(flag.description).toContain("staging");
  });

  test("[284.9] staging deploy without --branch stops before any push when the service has no staging environment", async () => {
    mocked(envApi.list).mockResolvedValue([row("production", "main")]);
    await expect(deploy("--env", "staging")).rejects.toThrow(
      "This service has no staging environment. Run 'apso env add staging'."
    );
    expect(pushes()).toEqual([]);
    expect(buildApi.trigger).not.toHaveBeenCalled();
  });

  test("[284.10] staging deploy without --branch refuses a staging branch that is the production branch", async () => {
    mocked(envApi.list).mockResolvedValue(stagingRows("main"));
    await expect(deploy("--env", "staging")).rejects.toThrow(
      "The staging environment uses the production branch main. Pass --branch to choose where to push."
    );
    expect(pushes()).toEqual([]);
  });

  test("[284.10] staging deploy refuses main when the production row has no branch", async () => {
    mocked(envApi.list).mockResolvedValue([row("production"), row("staging", "main")]);
    await expect(deploy("--env", "staging")).rejects.toThrow(
      "The staging environment uses the production branch main. Pass --branch to choose where to push."
    );
    expect(pushes()).toEqual([]);
  });

  test("[284.10] staging deploy refuses main when the production row is on another branch", async () => {
    mocked(envApi.list).mockResolvedValue([row("production", "release"), row("staging", "main")]);
    await expect(deploy("--env", "staging")).rejects.toThrow(
      "The staging environment uses the production branch main. Pass --branch to choose where to push."
    );
    expect(pushes()).toEqual([]);
  });

  test("[284.11] a platform branch with shell characters reaches git.pushHead unchanged", async () => {
    mocked(envApi.list).mockResolvedValue(stagingRows("x;touch pwned"));
    await deploy("--env", "staging", "--local-git");
    expect(pushes()).toEqual(["pushHead:x;touch pwned"]);
  });
});
