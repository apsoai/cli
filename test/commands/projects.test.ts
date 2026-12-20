import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import * as path from "path";
import Projects from "../../src/commands/projects";
import { credentials, projectLink } from "../../src/lib/config";
import { servicesApi, workspacesApi } from "../../src/lib/api/services";
import { PaginatedResponse, Service, Workspace } from "../../src/lib/api/types";
import * as telemetry from "../../src/lib/telemetry/telemetry";

const root = path.resolve(__dirname, "../..");

type OclifError = { message: string; oclif?: { exit?: number } };

const workspace: Workspace = {
  id: "42",
  slug: "932b7e38",
  name: "Audit Workspace",
  type: "company",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const service: Service = {
  id: "100",
  workspaceId: "42",
  slug: "cli-audit-ts",
  name: "CLI Audit TS",
  status: "active",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function paginated(data: Service[]): PaginatedResponse<Service> {
  return {
    data,
    meta: {
      total: data.length,
      page: 1,
      pageSize: data.length > 0 ? data.length : 1,
      totalPages: 1,
    },
  };
}

const runCommand = async (args: string[]): Promise<OclifError | null> =>
  Projects.run(args, root).then(
    () => null,
    (error: unknown) => error as OclifError
  );

describe("apso projects (#356)", () => {
  let logged: string[];
  let originalExitCode: typeof process.exitCode;
  let isValidSpy: jest.SpiedFunction<typeof credentials.isValid>;
  let workspaceGetSpy: jest.SpiedFunction<typeof workspacesApi.get>;
  let serviceListSpy: jest.SpiedFunction<typeof servicesApi.list>;
  let linkReadSpy: jest.SpiedFunction<typeof projectLink.read>;

  beforeEach(() => {
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    logged = [];

    jest
      .spyOn(Projects.prototype, "log")
      .mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      });
    isValidSpy = jest.spyOn(credentials, "isValid").mockReturnValue(true);
    workspaceGetSpy = jest
      .spyOn(workspacesApi, "get")
      .mockResolvedValue(workspace);
    serviceListSpy = jest
      .spyOn(servicesApi, "list")
      .mockResolvedValue(paginated([]));
    linkReadSpy = jest.spyOn(projectLink, "read").mockReturnValue(null);

    jest.spyOn(telemetry, "captureException").mockImplementation(() => {
      // Suppress telemetry in tests.
    });
    jest.spyOn(telemetry, "capturePostHogException").mockImplementation(() => {
      // Suppress telemetry in tests.
    });
    jest.spyOn(telemetry, "track").mockImplementation(() => {
      // Suppress telemetry in tests.
    });
    jest.spyOn(telemetry, "shutdownTelemetry").mockImplementation(async () => {
      // Suppress telemetry in tests.
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.exitCode = originalExitCode;
  });

  it("[356.1] prints an empty JSON array when the workspace has no services", async () => {
    const error = await runCommand(["--json", "-w", "932b7e38"]);

    expect(error).toBeNull();
    expect(process.exitCode).toBeUndefined();
    expect(workspaceGetSpy).toHaveBeenCalledWith("932b7e38");
    expect(serviceListSpy).toHaveBeenCalledWith("42");
    expect(linkReadSpy).not.toHaveBeenCalled();
    expect(logged.join("\n").trim()).toBe("[]");
  });

  it("[356.2] prints a JSON array when the workspace has one service", async () => {
    serviceListSpy.mockResolvedValue(paginated([service]));

    const error = await runCommand(["--json", "-w", "932b7e38"]);

    expect(error).toBeNull();
    expect(process.exitCode).toBeUndefined();
    expect(workspaceGetSpy).toHaveBeenCalledWith("932b7e38");
    expect(serviceListSpy).toHaveBeenCalledWith("42");
    expect(linkReadSpy).not.toHaveBeenCalled();

    const parsed = JSON.parse(logged.join("\n")) as Array<{
      id: string;
      slug: string;
    }>;
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ id: "100", slug: "cli-audit-ts" });
  });

  it("[356.3] prints the plain text message for an empty workspace without --json", async () => {
    const error = await runCommand(["-w", "932b7e38"]);

    expect(error).toBeNull();
    expect(process.exitCode).toBeUndefined();
    expect(workspaceGetSpy).toHaveBeenCalledWith("932b7e38");
    expect(serviceListSpy).toHaveBeenCalledWith("42");
    expect(linkReadSpy).not.toHaveBeenCalled();
    expect(logged.join("\n").trim()).toBe(
      'No services found in workspace "932b7e38".'
    );
  });

  it("[356.4] rejects the command when local credentials are missing or expired", async () => {
    isValidSpy.mockReturnValue(false);

    const error = await runCommand(["--json", "-w", "932b7e38"]);

    expect(error).not.toBeNull();
    expect(error?.oclif?.exit).toBeGreaterThan(0);
    expect(error?.message).toBe("Not logged in. Run 'apso login' first.");
    expect(workspaceGetSpy).not.toHaveBeenCalled();
    expect(serviceListSpy).not.toHaveBeenCalled();
  });
});
