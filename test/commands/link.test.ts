import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";
import fs from "fs";
import * as os from "os";
import * as path from "path";
import Link from "../../src/commands/link";
import { workspacesApi, servicesApi } from "../../src/lib/api/services";
import { Service, Workspace } from "../../src/lib/api/types";
import * as telemetry from "../../src/lib/telemetry/telemetry";

// apsoai/cli#261: apso link writes the service identity into .apsorc.
const root = path.resolve(__dirname, "../..");

const workspace: Workspace = {
  id: "7",
  slug: "my-team",
  name: "My Team",
  type: "company",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const service = (over: Partial<Service>): Service => ({
  id: "42",
  workspaceId: "7",
  slug: "my-api",
  name: "My API",
  status: "active",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const savedEnv = { ...process.env };
const cwd = process.cwd();
let work: string;
let originalExitCode: typeof process.exitCode;
let output: string[];

beforeEach(() => {
  originalExitCode = process.exitCode;
  process.exitCode = undefined;
  work = fs.mkdtempSync(path.join(os.tmpdir(), "apso-link-"));
  const configDir = path.join(work, "config");
  fs.mkdirSync(configDir);
  fs.writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ telemetryDisabled: true })
  );
  const project = path.join(work, "project");
  fs.mkdirSync(project);
  process.chdir(project);
  process.env.HOME = work;
  process.env.APSO_CONFIG_DIR = configDir;
  process.env.APSO_NONINTERACTIVE = "1";
  process.env.APSO_TOKEN = "tok-261";

  output = [];
  const capture = (...args: unknown[]) => {
    output.push(args.map(String).join(" "));
  };
  jest.spyOn(Link.prototype, "log").mockImplementation(capture);
  jest.spyOn(Link.prototype, "warn").mockImplementation((w) => {
    capture(w);
    return w;
  });
  jest.spyOn(workspacesApi, "get").mockResolvedValue(workspace);
  jest.spyOn(telemetry, "captureException").mockImplementation(() => {
    /* no-op */
  });
  jest.spyOn(telemetry, "capturePostHogException").mockImplementation(() => {
    /* no-op */
  });
  jest.spyOn(telemetry, "track").mockImplementation(() => {
    /* no-op */
  });
  jest.spyOn(telemetry, "shutdownTelemetry").mockImplementation(async () => {
    /* no-op */
  });
});

afterEach(() => {
  process.exitCode = originalExitCode;
  jest.restoreAllMocks();
  process.chdir(cwd);
  for (const key of Object.keys(process.env))
    if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  fs.rmSync(work, { recursive: true, force: true });
});

describe("apso link writes service identity", () => {
  test("[261.3] writes serviceName, serviceId and workspaceId into .apsorc after apso link", async () => {
    fs.writeFileSync(
      ".apsorc",
      JSON.stringify({ version: 2, rootFolder: "src", entities: [] }, null, 2) +
        "\n"
    );
    const create = jest
      .spyOn(servicesApi, "create")
      .mockResolvedValue(
        service({ id: "99", slug: "new-api", name: "New API" })
      );

    await Link.run(["--workspace", "my-team", "--create", "New API"], root);

    expect(create).toHaveBeenCalledWith("7", { name: "New API" });
    const apsorc = JSON.parse(fs.readFileSync(".apsorc").toString());
    expect(apsorc.serviceName).toBe("new-api");
    expect(apsorc.serviceId).toBe("99");
    expect(apsorc.workspaceId).toBe("7");
    expect(fs.existsSync(path.join(".apso", "link.json"))).toBe(true);
  });

  test("[261.16] warns and keeps .apsorc unchanged when apso link cannot parse it", async () => {
    const raw =
      '{\n  // comment\n  "version": 2,\n  "rootFolder": "src",\n  "entities": []\n}\n';
    fs.writeFileSync(".apsorc", raw);
    const bytes = fs.readFileSync(".apsorc");
    jest
      .spyOn(servicesApi, "get")
      .mockResolvedValue(service({ id: "42", slug: "my-api" }));

    await Link.run(["--workspace", "my-team", "--service", "my-api"], root);

    const text = output.join("\n");
    expect(text).toContain("serviceName");
    expect(text).toContain("my-api");
    expect(text).toContain('"serviceId": "42"');
    expect(fs.readFileSync(".apsorc").equals(bytes)).toBe(true);
  });
});

describe("identity write recovery", () => {
  test("[385.4] completes linking and warns when the identity write is denied", async () => {
    process.env.APSO_TOKEN = "tok-385";
    fs.writeFileSync(".apsorc", JSON.stringify({ version: 2, entities: [] }));
    const create = jest
      .spyOn(servicesApi, "create")
      .mockResolvedValue(
        service({ id: "99", slug: "new-api", name: "New API" })
      );
    const write = fs.writeFileSync;
    let failures = 0;
    jest
      .spyOn(fs, "writeFileSync")
      .mockImplementation((file, data, options) => {
        if (
          path.resolve(String(file)) === path.resolve(".apsorc") &&
          String(data).includes('"serviceName"') &&
          String(data).includes('"serviceId"') &&
          String(data).includes('"workspaceId"')
        ) {
          failures++;
          throw Object.assign(new Error("permission denied"), {
            code: "EACCES",
          });
        }
        return write(file, data, options);
      });

    await Link.run(["--workspace", "my-team", "--create", "New API"], root);

    expect(process.exitCode).toBeUndefined();
    expect(failures).toBe(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith("7", { name: "New API" });
    expect(
      JSON.parse(fs.readFileSync(path.join(".apso", "link.json")).toString())
        .serviceId
    ).toBe("99");
    const warning = jest
      .mocked(Link.prototype.warn)
      .mock.calls.flat()
      .map(String)
      .join("\n");
    for (const value of [
      "serviceName",
      "new-api",
      "serviceId",
      "99",
      "workspaceId",
      "7",
      ".apsorc",
      "write access",
      "disk space",
      "complete",
      "restore",
      "registered and linked",
      "could not be written",
      "by hand",
    ])
      expect(warning).toContain(value);
    expect(output.join("\n")).toContain("Linked to workspace");
  });
});
