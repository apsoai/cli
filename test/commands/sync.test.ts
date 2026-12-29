import {
  expect,
  jest,
  afterEach,
  beforeEach,
  describe,
  test,
} from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import Sync from "../../src/commands/sync";
import {
  buildApi,
  githubApi,
  schemaApi,
  servicesApi,
} from "../../src/lib/api/services";
import type { ApsorcType } from "../../src/lib/apsorc-parser";
import {
  credentials,
  globalConfig,
  projectLink,
  type ProjectLinkFile,
} from "../../src/lib/config";
import { serverSidePush } from "../../src/lib/deploy/server-push";
import * as git from "../../src/lib/git";
import * as authFlow from "../../src/lib/github/auth-flow";
import * as telemetry from "../../src/lib/telemetry/telemetry";

jest.mock("../../src/lib/deploy/server-push", () => ({
  serverSidePush: jest.fn(),
}));
jest.mock("../../src/lib/git", () => ({
  gitAvailable: jest.fn(),
  initRepo: jest.fn(),
  localRepoFullName: jest.fn(),
  setOrigin: jest.fn(),
  httpsUrlFor: jest.fn(),
  commitAll: jest.fn(),
  pushHead: jest.fn(),
}));

const root = path.resolve(__dirname, "../..");

const localSchema = {
  version: 2,
  rootFolder: "src",
  apiType: "Rest",
  entities: [
    {
      name: "Prospect",
      created_at: true,
      updated_at: true,
      fields: [{ name: "full_name", type: "text" }],
    },
  ],
  relationships: [],
} as unknown as ApsorcType;

const link: ProjectLinkFile = {
  workspaceId: "1",
  workspaceSlug: "mavric",
  serviceId: "76",
  serviceSlug: "8e249e75",
  linkedAt: "2026-12-28T00:00:00.000Z",
};

const noop = () => {
  /* no-op */
};
const asyncNoop = async () => {
  /* no-op */
};

const mocked = <T>(fn: T) => fn as unknown as jest.Mock<(...a: any[]) => any>;

const setTty = (
  stream: NodeJS.ReadStream | NodeJS.WriteStream,
  value: boolean | undefined
) => {
  Object.defineProperty(stream, "isTTY", { value, configurable: true });
};

const restoreTty = (
  stream: NodeJS.ReadStream | NodeJS.WriteStream,
  descriptor: PropertyDescriptor | undefined
) => {
  if (descriptor) {
    Object.defineProperty(stream, "isTTY", descriptor);
  } else {
    delete (stream as { isTTY?: boolean }).isTTY;
  }
};

describe("apso sync", () => {
  const originalCwd = process.cwd();
  let dir: string;
  let logs: string[];
  let originalExitCode: typeof process.exitCode;
  let originalCi: string | undefined;
  let originalStdinTty: PropertyDescriptor | undefined;
  let originalStdoutTty: PropertyDescriptor | undefined;
  let buildTriggerSpy: jest.SpiedFunction<typeof buildApi.trigger>;
  let schemaDiffSpy: jest.SpiedFunction<typeof schemaApi.diff>;
  let schemaUpdateSpy: jest.SpiedFunction<typeof schemaApi.update>;
  let updateSyncSpy: jest.SpiedFunction<typeof projectLink.updateSyncMetadata>;

  beforeEach(() => {
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    originalCi = process.env.CI;
    delete process.env.CI;
    originalStdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    originalStdoutTty = Object.getOwnPropertyDescriptor(
      process.stdout,
      "isTTY"
    );
    setTty(process.stdin, true);
    setTty(process.stdout, true);

    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-sync-"));
    fs.writeFileSync(
      path.join(dir, ".apsorc"),
      JSON.stringify(localSchema, null, 2)
    );
    process.chdir(dir);

    logs = [];
    jest.clearAllMocks();
    jest
      .spyOn(Sync.prototype, "log")
      .mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
    jest.spyOn(credentials, "isValid").mockReturnValue(true);
    jest.spyOn(projectLink, "read").mockReturnValue(link);
    jest.spyOn(globalConfig, "read").mockReturnValue({
      apiUrl: "https://app.apso.cloud",
      webUrl: "https://app.apso.cloud",
      verbose: false,
      noColor: false,
      telemetryDisabled: false,
      telemetryNoticeShown: true,
    });
    updateSyncSpy = jest
      .spyOn(projectLink, "updateSyncMetadata")
      .mockImplementation(noop);
    schemaDiffSpy = jest.spyOn(schemaApi, "diff").mockResolvedValue({
      hasChanges: true,
      added: ["entity Prospect"],
      removed: [],
      modified: [],
    });
    schemaUpdateSpy = jest
      .spyOn(schemaApi, "update")
      .mockResolvedValue(localSchema);
    buildTriggerSpy = jest.spyOn(buildApi, "trigger").mockResolvedValue({
      id: "76",
      serviceId: "76",
      status: "building",
      startedAt: "2026-12-28T00:00:00.000Z",
    });
    jest.spyOn(servicesApi, "get").mockResolvedValue({
      id: "76",
      workspaceId: "1",
      slug: "8e249e75",
      name: "sales-factory-api",
      status: "active",
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
      githubRepo: undefined,
    });
    jest.spyOn(githubApi, "getConnection").mockResolvedValue({
      connected: true,
      connectionId: "conn-1",
      login: "cultron",
    });
    jest.spyOn(githubApi, "connectRepo").mockResolvedValue({ success: true });
    mocked(serverSidePush).mockImplementation(asyncNoop);
    mocked(git.gitAvailable).mockReturnValue(true);
    mocked(git.localRepoFullName).mockReturnValue("mavric/sales-factory-api");
    mocked(git.httpsUrlFor).mockImplementation(
      (repo: string) => `https://github.com/${repo}.git`
    );
    mocked(git.commitAll).mockReturnValue(false);
    mocked(git.pushHead).mockImplementation(noop);
    jest.spyOn(telemetry, "captureException").mockImplementation(noop);
    jest.spyOn(telemetry, "capturePostHogException").mockImplementation(noop);
    jest.spyOn(telemetry, "track").mockImplementation(noop);
    jest.spyOn(telemetry, "shutdownTelemetry").mockImplementation(asyncNoop);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
    process.exitCode = originalExitCode;
    if (originalCi === undefined) {
      delete process.env.CI;
    } else {
      process.env.CI = originalCi;
    }
    restoreTty(process.stdin, originalStdinTty);
    restoreTty(process.stdout, originalStdoutTty);
  });

  test("pushes .apsorc schema, connects GitHub repo, pushes code, and never triggers deploy", async () => {
    await Sync.run(["--yes"], root);

    expect(schemaDiffSpy).toHaveBeenCalledWith(
      "mavric",
      "8e249e75",
      localSchema
    );
    expect(schemaUpdateSpy).toHaveBeenCalledWith(
      "mavric",
      "8e249e75",
      localSchema
    );
    expect(updateSyncSpy).toHaveBeenCalledTimes(1);
    expect(githubApi.connectRepo).toHaveBeenCalledWith(
      "76",
      "conn-1",
      "mavric/sales-factory-api"
    );
    expect(serverSidePush).toHaveBeenCalledWith(
      expect.objectContaining({
        serviceId: "76",
        connectionId: "conn-1",
        branch: "main",
      })
    );
    expect(buildTriggerSpy).not.toHaveBeenCalled();
    expect(logs.join("\n")).toContain("Sync complete.");
    expect(logs.join("\n")).toContain("apso deploy");
  });

  test("continues to GitHub sync when schema is already in sync", async () => {
    schemaDiffSpy.mockResolvedValue({
      hasChanges: false,
      added: [],
      removed: [],
      modified: [],
    });

    await Sync.run(["--yes"], root);

    expect(schemaUpdateSpy).not.toHaveBeenCalled();
    expect(githubApi.connectRepo).toHaveBeenCalledWith(
      "76",
      "conn-1",
      "mavric/sales-factory-api"
    );
    expect(serverSidePush).toHaveBeenCalledTimes(1);
    expect(buildTriggerSpy).not.toHaveBeenCalled();
    expect(logs.join("\n")).toContain("Schema is already in sync.");
  });

  test("prefers explicit --repo flag and pushes with --local-git", async () => {
    mocked(git.localRepoFullName).mockReturnValue("cultron/old-repo");

    await Sync.run(
      [
        "--yes",
        "--repo",
        "mavric/sales-factory-api",
        "--local-git",
        "--branch",
        "staging",
      ],
      root
    );

    expect(githubApi.connectRepo).toHaveBeenCalledWith(
      "76",
      "conn-1",
      "mavric/sales-factory-api"
    );
    expect(git.setOrigin).toHaveBeenCalledWith(
      expect.any(String),
      "https://github.com/mavric/sales-factory-api.git"
    );
    expect(git.pushHead).toHaveBeenCalledWith(expect.any(String), "staging");
    expect(serverSidePush).not.toHaveBeenCalled();
    expect(buildTriggerSpy).not.toHaveBeenCalled();
  });

  test("delegates org OAuth restriction recovery to connectRepoWithAuthRecovery", async () => {
    const recoverySpy = jest
      .spyOn(authFlow, "connectRepoWithAuthRecovery")
      .mockResolvedValue({ connectionId: "conn-reauthed" });

    await Sync.run(["--yes", "--repo", "mavric/sales-factory-api"], root);

    expect(recoverySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        serviceId: "76",
        connectionId: "conn-1",
        repoFullName: "mavric/sales-factory-api",
        workspaceId: "1",
        workspaceSlug: "mavric",
      })
    );
    expect(serverSidePush).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "conn-reauthed",
      })
    );
  });

  test("--skip-code pushes schema only", async () => {
    await Sync.run(["--yes", "--skip-code"], root);

    expect(schemaUpdateSpy).toHaveBeenCalledTimes(1);
    expect(servicesApi.get).not.toHaveBeenCalled();
    expect(githubApi.connectRepo).not.toHaveBeenCalled();
    expect(serverSidePush).not.toHaveBeenCalled();
  });

  test("--skip-schema syncs GitHub code only", async () => {
    await Sync.run(["--yes", "--skip-schema"], root);

    expect(schemaDiffSpy).not.toHaveBeenCalled();
    expect(schemaUpdateSpy).not.toHaveBeenCalled();
    expect(githubApi.connectRepo).toHaveBeenCalledTimes(1);
    expect(serverSidePush).toHaveBeenCalledTimes(1);
  });

  test("refuses non-interactive schema push without --yes", async () => {
    setTty(process.stdin, false);

    await expect(Sync.run([], root)).rejects.toThrow(/--yes/);
    expect(schemaUpdateSpy).not.toHaveBeenCalled();
    expect(serverSidePush).not.toHaveBeenCalled();
  });

  test("rejects running with both --skip-schema and --skip-code", async () => {
    await expect(
      Sync.run(["--skip-schema", "--skip-code"], root)
    ).rejects.toThrow("Nothing to sync");
  });
});
