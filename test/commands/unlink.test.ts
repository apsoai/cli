import { expect, jest, afterEach, beforeEach, describe, test } from "@jest/globals";
import * as path from "path";
import inquirer from "inquirer";
import Unlink from "../../src/commands/unlink";
import { projectLink, ProjectLinkFile } from "../../src/lib/config";
import * as telemetry from "../../src/lib/telemetry/telemetry";

const root = path.resolve(__dirname, "../..");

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
  Unlink.run(args, root).then(
    () => null,
    (error: unknown) => error as OclifError
  );

describe("apso unlink non-interactive guard", () => {
  let logged: string[];
  let originalExitCode: typeof process.exitCode;
  let originalCi: string | undefined;
  let originalNonInteractive: string | undefined;
  let originalStdinTty: PropertyDescriptor | undefined;
  let originalStdoutTty: PropertyDescriptor | undefined;
  let readSpy: jest.SpiedFunction<typeof projectLink.read>;
  let removeSpy: jest.SpiedFunction<typeof projectLink.remove>;
  let promptSpy: jest.SpiedFunction<typeof inquirer.prompt>;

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

    logged = [];
    jest.spyOn(Unlink.prototype, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    readSpy = jest.spyOn(projectLink, "read").mockReturnValue(link);
    removeSpy = jest.spyOn(projectLink, "remove").mockImplementation(() => { /* no-op */ });
    promptSpy = jest.spyOn(inquirer, "prompt").mockResolvedValue({ confirm: false });
    jest.spyOn(telemetry, "captureException").mockImplementation(() => { /* no-op */ });
    jest.spyOn(telemetry, "capturePostHogException").mockImplementation(() => { /* no-op */ });
    jest.spyOn(telemetry, "track").mockImplementation(() => { /* no-op */ });
    jest.spyOn(telemetry, "shutdownTelemetry").mockImplementation(async () => { /* no-op */ });
  });

  afterEach(() => {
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

  test("[353.3] refuses unlink without --yes when stdin is not a TTY", async () => {
    setTty(process.stdin, false);

    const error = await runCommand();

    expect(error).toMatchObject({ oclif: { exit: 2 } });
    expect(error?.message).toContain("Running non-interactively");
    expect(error?.message).toContain("--yes");
    expect(error?.message).not.toContain("ERR_USE_AFTER_CLOSE");
    expect(promptSpy).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
  });

  test("[353.6] unlinks the project with --yes when stdin is not a TTY", async () => {
    setTty(process.stdin, false);

    const error = await runCommand(["--yes"]);

    expect(error).toBeNull();
    expect(process.exitCode).toBeUndefined();
    expect(promptSpy).not.toHaveBeenCalled();
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(logged.join("\n")).toContain("Project unlinked.");
  });

  test("[353.8] exits 0 without --yes when no project link exists and stdin is not a TTY", async () => {
    setTty(process.stdin, false);
    readSpy.mockReturnValue(null);

    const error = await runCommand();

    expect(error).toBeNull();
    expect(process.exitCode).toBeUndefined();
    expect(promptSpy).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(logged.join("\n")).toContain("Project is not linked. Nothing to do.");
  });

  test.each([
    ["CI=true", () => { process.env.CI = "true"; }],
    ["APSO_NONINTERACTIVE=1", () => { process.env.APSO_NONINTERACTIVE = "1"; }],
    ["stdout.isTTY=false", () => { setTty(process.stdout, false); }],
  ])("[353.9] refuses unlink without --yes when %s", async (_label: string, configure: () => void) => {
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
    expect(logged.join("\n")).toContain("Unlink cancelled.");
    expect(removeSpy).not.toHaveBeenCalled();
  });
});
