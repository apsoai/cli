import { expect, jest, afterEach, beforeEach, describe, test } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import inquirer from "inquirer";
import SchemaPull from "../../../src/commands/schema/pull";
import { schemaApi } from "../../../src/lib/api/services";
import { ApsorcType } from "../../../src/lib/apsorc-parser";
import { credentials, projectLink, ProjectLinkFile } from "../../../src/lib/config";
import * as configManager from "../../../src/lib/config/manager";
import * as telemetry from "../../../src/lib/telemetry/telemetry";

const root = path.resolve(__dirname, "../../..");

const localSchema = {
  version: 2,
  rootFolder: "src",
  apiType: "Rest",
  entities: [],
  relationships: [],
} as unknown as ApsorcType;

const remoteSchema = {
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
  SchemaPull.run(args, root).then(
    () => null,
    (error: unknown) => error as OclifError
  );

describe("apso schema pull non-interactive guard", () => {
  const cwd = process.cwd();
  let dir: string;
  let configPath: string;
  let logged: string[];
  let originalExitCode: typeof process.exitCode;
  let originalCi: string | undefined;
  let originalNonInteractive: string | undefined;
  let originalStdinTty: PropertyDescriptor | undefined;
  let originalStdoutTty: PropertyDescriptor | undefined;
  let promptSpy: jest.SpiedFunction<typeof inquirer.prompt>;
  let backupSpy: jest.SpiedFunction<typeof configManager.createBackup>;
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

    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-pull-"));
    configPath = path.join(fs.realpathSync(dir), ".apsorc");
    fs.writeFileSync(configPath, JSON.stringify(localSchema, null, 2));
    process.chdir(dir);

    logged = [];
    jest.spyOn(SchemaPull.prototype, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    jest.spyOn(credentials, "isValid").mockReturnValue(true);
    jest.spyOn(projectLink, "read").mockReturnValue(link);
    syncSpy = jest.spyOn(projectLink, "updateSyncMetadata").mockImplementation(() => { /* no-op */ });
    jest.spyOn(schemaApi, "get").mockResolvedValue(remoteSchema);
    backupSpy = jest
      .spyOn(configManager, "createBackup")
      .mockReturnValue(path.join(fs.realpathSync(dir), ".apso", "backups", ".apsorc-backup"));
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

  test("[353.2] refuses schema pull without --yes when stdin is not a TTY", async () => {
    setTty(process.stdin, false);
    const before = fs.readFileSync(configPath);

    const error = await runCommand();

    expect(error).toMatchObject({ oclif: { exit: 2 } });
    expect(error?.message).toContain("Running non-interactively");
    expect(error?.message).toContain("--yes");
    expect(error?.message).not.toContain("ERR_USE_AFTER_CLOSE");
    expect(promptSpy).not.toHaveBeenCalled();
    expect(backupSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(configPath).equals(before)).toBe(true);
    expect(syncSpy).not.toHaveBeenCalled();
  });

  test("[353.5] pulls the remote schema with --yes when stdin is not a TTY", async () => {
    setTty(process.stdin, false);

    const error = await runCommand(["--yes"]);

    expect(error).toBeNull();
    expect(process.exitCode).toBeUndefined();
    expect(promptSpy).not.toHaveBeenCalled();
    expect(backupSpy).toHaveBeenCalledTimes(1);
    expect(backupSpy).toHaveBeenCalledWith(configPath);
    expect(fs.readFileSync(configPath, "utf8")).toBe(JSON.stringify(remoteSchema, null, 2));
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(logged.join("\n")).toContain("Schema pulled successfully.");
  });

  test.each([
    ["CI=true", () => { process.env.CI = "true"; }],
    ["APSO_NONINTERACTIVE=1", () => { process.env.APSO_NONINTERACTIVE = "1"; }],
    ["stdout.isTTY=false", () => { setTty(process.stdout, false); }],
  ])("[353.9] refuses schema pull without --yes when %s", async (_label: string, configure: () => void) => {
    configure();

    const error = await runCommand();

    expect(error).toMatchObject({ oclif: { exit: 2 } });
    expect(error?.message).toContain("Running non-interactively");
    expect(error?.message).toContain("--yes");
    expect(promptSpy).not.toHaveBeenCalled();
  });

  test("[353.10] preserves interactive prompt, default false, and cancellation when both streams are TTYs", async () => {
    const error = await runCommand();

    expect(error).toBeNull();
    expect(process.exitCode).toBeUndefined();
    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(promptSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        type: "confirm",
        name: "confirm",
        default: false,
      }),
    ]);
    expect(logged.join("\n")).toContain("Pull cancelled.");
    expect(backupSpy).not.toHaveBeenCalled();
  });
});
