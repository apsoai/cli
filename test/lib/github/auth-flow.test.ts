import {
  expect,
  jest,
  afterEach,
  beforeEach,
  describe,
  test,
} from "@jest/globals";
import { api, ApiClientError } from "../../../src/lib/api/client";
import { githubApi, servicesApi } from "../../../src/lib/api/services";
import { globalConfig } from "../../../src/lib/config";
import {
  buildGithubAuthorizeUrl,
  connectRepoWithAuthRecovery,
  ensureGithubConnection,
  isGithubAccessError,
} from "../../../src/lib/github/auth-flow";

const noop = () => {
  /* no-op */
};
const asyncNoop = async () => {
  /* no-op */
};

describe("github auth-flow helpers", () => {
  const originalCi = process.env.CI;

  beforeEach(() => {
    delete process.env.CI;
    jest.spyOn(globalConfig, "read").mockReturnValue({
      apiUrl: "https://app.apso.cloud",
      webUrl: "https://app.apso.cloud",
      verbose: false,
      noColor: false,
      telemetryDisabled: false,
      telemetryNoticeShown: true,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalCi === undefined) {
      delete process.env.CI;
    } else {
      process.env.CI = originalCi;
    }
  });

  test("buildGithubAuthorizeUrl includes workspace, optional service, and reauth parameters", () => {
    const url = buildGithubAuthorizeUrl({
      workspaceId: "1",
      workspaceSlug: "mavric",
      serviceId: "76",
      reauth: true,
    });

    expect(url).toBe(
      "https://app.apso.cloud/api/github/authorize?workspaceId=1&workspaceSlug=mavric&serviceId=76&reauth=1"
    );
  });

  test("servicesApi.get falls back to infrastructure_details owner and repoName", async () => {
    jest.spyOn(api, "get").mockResolvedValue({
      data: [
        {
          id: 76,
          workspaceId: 1,
          slug: "8e249e75",
          name: "sales-factory-api",
          status: "active",
          // eslint-disable-next-line camelcase
          infrastructure_details: {
            githubOwner: "mavric",
            repoName: "sales-factory-api",
          },
        },
      ],
    });

    const svc = await servicesApi.get("1", "8e249e75");
    expect(svc.githubRepo).toBe("mavric/sales-factory-api");
  });

  test("isGithubAccessError matches org OAuth restrictions and ignores plan limits", () => {
    expect(
      isGithubAccessError(
        new Error(
          "Failed to Connect Repository: the mavric organization has enabled OAuth App access restrictions"
        )
      )
    ).toBe(true);
    expect(
      isGithubAccessError(new Error("Failed to Connect Repository: Not Found"))
    ).toBe(true);
    expect(isGithubAccessError(new ApiClientError("Forbidden", 403))).toBe(
      true
    );

    const limitErr = new ApiClientError("Plan limit reached", 403);
    limitErr.code = "SERVICE_LIMIT_REACHED";
    expect(isGithubAccessError(limitErr)).toBe(false);

    expect(isGithubAccessError(new Error("Database connection timeout"))).toBe(
      false
    );
  });

  test("ensureGithubConnection returns existing connection when connected and not forced", async () => {
    jest.spyOn(githubApi, "getConnection").mockResolvedValue({
      connected: true,
      connectionId: "conn-1",
      login: "cultron",
    });
    const openUrl = jest.fn(async () => {
      // no-op
    });
    const logs: string[] = [];

    const conn = await ensureGithubConnection({
      workspaceId: "1",
      log: (msg = "") => logs.push(msg),
      openUrl,
      sleep: asyncNoop,
    });

    expect(conn.connectionId).toBe("conn-1");
    expect(openUrl).not.toHaveBeenCalled();
  });

  test("ensureGithubConnection opens Apso authorize URL and polls until connected", async () => {
    jest
      .spyOn(githubApi, "getConnection")
      .mockResolvedValueOnce({ connected: false })
      .mockResolvedValueOnce({ connected: false })
      .mockResolvedValueOnce({
        connected: true,
        connectionId: "conn-2",
        login: "cultron",
      });
    const openUrl = jest.fn(async () => {
      // no-op
    });
    const logs: string[] = [];

    const conn = await ensureGithubConnection({
      workspaceId: "1",
      workspaceSlug: "mavric",
      serviceId: "76",
      timeoutSeconds: 30,
      pollIntervalMs: 1,
      log: (msg = "") => logs.push(msg),
      openUrl,
      sleep: asyncNoop,
    });

    expect(conn.connectionId).toBe("conn-2");
    expect(openUrl).toHaveBeenCalledWith(
      "https://app.apso.cloud/api/github/authorize?workspaceId=1&workspaceSlug=mavric&serviceId=76"
    );
    expect(logs.join("\n")).toContain(
      "https://app.apso.cloud/api/github/authorize?workspaceId=1&workspaceSlug=mavric&serviceId=76"
    );
  });

  test("ensureGithubConnection fails fast in CI with the Apso authorize URL", async () => {
    process.env.CI = "true";
    jest
      .spyOn(githubApi, "getConnection")
      .mockResolvedValue({ connected: false });
    const openUrl = jest.fn(async () => {
      // no-op
    });

    await expect(
      ensureGithubConnection({
        workspaceId: "1",
        log: noop,
        openUrl,
        sleep: asyncNoop,
      })
    ).rejects.toThrow(
      "https://app.apso.cloud/api/github/authorize?workspaceId=1"
    );
    expect(openUrl).not.toHaveBeenCalled();
  });

  test("connectRepoWithAuthRecovery recovers after org OAuth restriction via Apso link", async () => {
    const connectSpy = jest
      .spyOn(githubApi, "connectRepo")
      .mockRejectedValueOnce(
        new ApiClientError(
          "Failed to Connect Repository: Although you appear to have the correct authorization credentials, the mavric organization has enabled OAuth App access restrictions.",
          500
        )
      )
      .mockResolvedValueOnce({ success: true });
    jest.spyOn(githubApi, "getConnection").mockResolvedValue({
      connected: true,
      connectionId: "conn-updated",
      login: "cultron",
    });
    const openUrl = jest.fn(async () => {
      // no-op
    });
    const logs: string[] = [];

    const result = await connectRepoWithAuthRecovery({
      serviceId: "76",
      connectionId: "conn-1",
      repoFullName: "mavric/sales-factory-api",
      workspaceId: "1",
      workspaceSlug: "mavric",
      timeoutSeconds: 30,
      pollIntervalMs: 1,
      log: (msg = "") => logs.push(msg),
      openUrl,
      sleep: asyncNoop,
    });

    expect(result).toEqual({ connectionId: "conn-updated" });
    expect(openUrl).toHaveBeenCalledWith(
      "https://app.apso.cloud/api/github/authorize?workspaceId=1&workspaceSlug=mavric&serviceId=76&reauth=1"
    );
    expect(connectSpy).toHaveBeenNthCalledWith(
      1,
      "76",
      "conn-1",
      "mavric/sales-factory-api"
    );
    expect(connectSpy).toHaveBeenNthCalledWith(
      2,
      "76",
      "conn-updated",
      "mavric/sales-factory-api"
    );
    expect(logs.join("\n")).toContain('The "mavric" organization');
    expect(logs.join("\n")).not.toContain("github.com/settings/applications");
  });

  test("connectRepoWithAuthRecovery fails fast in CI with the Apso authorize URL", async () => {
    process.env.CI = "true";
    jest
      .spyOn(githubApi, "connectRepo")
      .mockRejectedValue(
        new ApiClientError(
          "Failed to Connect Repository: the mavric organization has enabled OAuth App access restrictions.",
          500
        )
      );
    const openUrl = jest.fn(async () => {
      // no-op
    });

    await expect(
      connectRepoWithAuthRecovery({
        serviceId: "76",
        connectionId: "conn-1",
        repoFullName: "mavric/sales-factory-api",
        workspaceId: "1",
        workspaceSlug: "mavric",
        log: noop,
        openUrl,
        sleep: asyncNoop,
      })
    ).rejects.toThrow(
      "https://app.apso.cloud/api/github/authorize?workspaceId=1&workspaceSlug=mavric&serviceId=76&reauth=1"
    );
    expect(openUrl).not.toHaveBeenCalled();
  });

  test("connectRepoWithAuthRecovery rethrows unrelated errors without opening browser", async () => {
    jest
      .spyOn(githubApi, "connectRepo")
      .mockRejectedValue(new Error("Service with ID 76 not found"));
    const openUrl = jest.fn(async () => {
      // no-op
    });

    await expect(
      connectRepoWithAuthRecovery({
        serviceId: "76",
        connectionId: "conn-1",
        repoFullName: "mavric/sales-factory-api",
        workspaceId: "1",
        log: noop,
        openUrl,
        sleep: asyncNoop,
      })
    ).rejects.toThrow("Service with ID 76 not found");
    expect(openUrl).not.toHaveBeenCalled();
  });
});
