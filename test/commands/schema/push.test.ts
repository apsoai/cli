import { expect, jest, afterEach, beforeEach, describe, test } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import inquirer from "inquirer";
import SchemaPush from "../../../src/commands/schema/push";
import { schemaApi } from "../../../src/lib/api/services";
import { ApsorcType } from "../../../src/lib/apsorc-parser";
import { credentials, projectLink, ProjectLinkFile } from "../../../src/lib/config";
import * as telemetry from "../../../src/lib/telemetry/telemetry";

const root = path.resolve(__dirname, "../../..");

const localSchema = {
  version: 2,
  rootFolder: "src",
  apiType: "Rest",
  entities: [
    {
      name: "Item",
      created_at: true,
      updated_at: true,
      fields: [{ name: "title", type: "text" }],
    },
  ],
  relationships: [],
} as unknown as ApsorcType;

const link: ProjectLinkFile = {
  workspaceId: "ws-1",
  workspaceSlug: "my-team",
  serviceId: "svc-1",
  serviceSlug: "my-api",
  linkedAt: "2026-01-01T00:00:00.000Z",
};

type OclifError = { message: string; oclif?: { exit?: number } };

const setTty = (stream: NodeJS.ReadStream | NodeJS.WriteStream, value: boolean | undefined) => {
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

const runCommand = async (args: string[] = []): Promise<OclifError | null> =>
  SchemaPush.run(args, root).then(
    () => null,
    (error: unknown) => error as OclifError
  );

describe("apso schema push non-interactive guard", () => {
  const cwd = process.cwd();
  let dir: string;
  let logged: string[];
  let originalExitCode: typeof process.exitCode;
  let originalCi: string | undefined;
  let originalNonInteractive: string | undefined;
  let originalStdinTty: PropertyDescriptor | undefined;
  let originalStdoutTty: PropertyDescriptor | undefined;
  let promptSpy: jest.SpiedFunction<typeof inquirer.prompt>;
  let diffSpy: jest.SpiedFunction<typeof schemaApi.diff>;
  let updateSpy: jest.SpiedFunction<typeof schemaApi.update>;
  let syncSpy: jest.SpiedFunction<typeof projectLink.updateSyncMetadata>;

  beforeEach(() => {
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    originalCi = process.env.CI;
    originalNonInteractive = process.env.APSO_NONINTERACTIVE;
    originalStdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    originalStdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

    delete process.env.CI;
    delete process.env.APSO_NONINTERACTIVE;
    setTty(process.stdin, true);
    setTty(process.stdout, true);

    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-push-"));
    fs.writeFileSync(path.join(dir, ".apsorc"), JSON.stringify(localSchema, null, 2));
    process.chdir(dir);

    logged = [];
    jest.spyOn(SchemaPush.prototype, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    jest.spyOn(credentials, "isValid").mockReturnValue(true);
    jest.spyOn(projectLink, "read").mockReturnValue(link);
    syncSpy = jest.spyOn(projectLink, "updateSyncMetadata").mockImplementation(() => { /* no-op */ });
    diffSpy = jest.spyOn(schemaApi, "diff").mockResolvedValue({
      hasChanges: true,
      added: ["entity Item"],
      removed: [],
      modified: [],
    });
    updateSpy = jest.spyOn(schemaApi, "update").mockResolvedValue(localSchema);
    promptSpy = jest.spyOn(inquirer, "prompt").mockResolvedValue({ confirm: false });
    jest.spyOn(telemetry, "captureException").mockImplementation(() => { /* no-op */ });
    jest.spyOn(telemetry, "capturePostHogException").mockImplementation(() => { /* no-op */ });
    jest.spyOn(telemetry, "track").mockImplementation(() => { /* no-op */ });
    jest.spyOn(telemetry, "shutdownTelemetry").mockImplementation(async () => { /* no-op */ });
  });

  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
    process.exitCode = originalExitCode;

    if (originalCi === undefined) {
      delete process.env.CI;
    } else {
      process.env.CI = originalCi;
    }

    if (originalNonInteractive === undefined) {
      delete process.env.APSO_NONINTERACTIVE;
    } else {
      process.env.APSO_NONINTERACTIVE = originalNonInteractive;
    }

    restoreTty(process.stdin, originalStdinTty);
    restoreTty(process.stdout, originalStdoutTty);
  });

  test("[353.1] refuses schema push without --yes when stdin is not a TTY", async () => {
    setTty(process.stdin, false);

    const error = await runCommand();

    expect(error).toMatchObject({ oclif: { exit: 2 } });
    expect(error?.message).toContain("Running non-interactively");
    expect(error?.message).toContain("--yes");
    expect(error?.message).not.toContain("ERR_USE_AFTER_CLOSE");
    expect(promptSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(syncSpy).not.toHaveBeenCalled();
  });

  test("[353.4] pushes schema changes with --yes when stdin is not a TTY", async () => {
    setTty(process.stdin, false);

    const error = await runCommand(["--yes"]);

    expect(error).toBeNull();
    expect(process.exitCode).toBeUndefined();
    expect(promptSpy).not.toHaveBeenCalled();
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith("my-team", "my-api", localSchema);
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(logged.join("\n")).toContain("Schema pushed successfully.");
  });

  test("[353.7] exits 0 without --yes when no schema changes exist and stdin is not a TTY", async () => {
    setTty(process.stdin, false);
    diffSpy.mockResolvedValue({
      hasChanges: false,
      added: [],
      removed: [],
      modified: [],
    });

    const error = await runCommand();

    expect(error).toBeNull();
    expect(process.exitCode).toBeUndefined();
    expect(promptSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(logged.join("\n")).toContain("Already in sync. Nothing to push.");
  });

  test.each([
    ["CI=true", () => { process.env.CI = "true"; }],
    ["APSO_NONINTERACTIVE=1", () => { process.env.APSO_NONINTERACTIVE = "1"; }],
    ["stdout.isTTY=false", () => { setTty(process.stdout, false); }],
  ])("[353.9] refuses schema push without --yes when %s", async (_label: string, configure: () => void) => {
    configure();

    const error = await runCommand();

    expect(error).toMatchObject({ oclif: { exit: 2 } });
    expect(error?.message).toContain("Running non-interactively");
    expect(error?.message).toContain("--yes");
    expect(promptSpy).not.toHaveBeenCalled();
  });

  test("[353.10] preserves interactive prompt, default true, and cancellation when both streams are TTYs", async () => {
    const error = await runCommand();

    expect(error).toBeNull();
    expect(process.exitCode).toBeUndefined();
    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(promptSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        type: "confirm",
        name: "confirm",
        default: true,
      }),
    ]);
    expect(logged.join("\n")).toContain("Push cancelled.");
    expect(updateSpy).not.toHaveBeenCalled();
  });
});
