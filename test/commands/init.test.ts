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
import inquirer from "inquirer";
import Init from "../../src/commands/init";
import { workspacesApi, servicesApi } from "../../src/lib/api/services";
import { Service, Workspace } from "../../src/lib/api/types";
import * as template from "../../src/lib/utils/template";
import * as gitHooks from "../../src/lib/utils/git-hooks";
import * as telemetry from "../../src/lib/telemetry/telemetry";

// apsoai/cli#261: apso init needs a login or APSO_TOKEN, registers the service
// and writes its identity into .apsorc. Scenarios in features/261.feature.
const root = path.resolve(__dirname, "../..");

type CliError = { message: string; oclif?: { exit?: number } };

const workspace: Workspace = {
  id: "7",
  slug: "my-team",
  name: "My Team",
  type: "company",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const service = (over: Partial<Service> = {}): Service => ({
  id: "42",
  workspaceId: "7",
  slug: "my-api",
  name: "My API",
  status: "active",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const listFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name));

const run = async (args: string[]): Promise<CliError | null> =>
  Init.run(args, root).then(
    () => null,
    (error: unknown) => error as CliError
  );

const savedEnv = { ...process.env };
const cwd = process.cwd();
const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

const setTty = (value: boolean) => {
  Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value, configurable: true });
};

const restoreTty = (
  stream: NodeJS.ReadStream | NodeJS.WriteStream,
  d: PropertyDescriptor | undefined
) => {
  if (d) Object.defineProperty(stream, "isTTY", d);
  else delete (stream as { isTTY?: boolean }).isTTY;
};

let work: string;
let originalExitCode: typeof process.exitCode;
let configDir: string;
let credentialsPath: string;
let listSpy: jest.SpiedFunction<typeof workspacesApi.list>;
let createSpy: jest.SpiedFunction<typeof servicesApi.create>;

/** The template clone writes a version 2 .apsorc, as the real templates do. */
const fakeClone = (projectPath: string): void => {
  if (fs.existsSync(projectPath))
    throw new Error(`Directory already exists: ${projectPath}`);
  fs.mkdirSync(projectPath, { recursive: true });
  fs.writeFileSync(
    path.join(projectPath, ".apsorc"),
    JSON.stringify(
      {
        version: 2,
        rootFolder: "src",
        language: "typescript",
        entities: [],
        relationships: [],
      },
      null,
      2
    ) + "\n"
  );
};

beforeEach(() => {
  originalExitCode = process.exitCode;
  process.exitCode = undefined;
  work = fs.mkdtempSync(path.join(os.tmpdir(), "apso-init-"));
  configDir = path.join(work, "config");
  credentialsPath = path.join(configDir, "credentials.json");
  fs.mkdirSync(configDir);
  fs.writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({
      activeWorkspaceSlug: "my-team",
      telemetryDisabled: true,
      telemetryNoticeShown: true,
    })
  );
  const project = path.join(work, "cwd");
  fs.mkdirSync(project);
  process.chdir(project);

  delete process.env.APSO_TOKEN;
  delete process.env.CI;
  process.env.HOME = work;
  process.env.APSO_CONFIG_DIR = configDir;
  process.env.APSO_API_URL = "https://api.test.invalid";
  process.env.APSO_NONINTERACTIVE = "1";

  jest.spyOn(Init.prototype, "log").mockImplementation(() => {
    /* quiet */
  });
  jest.spyOn(Init.prototype, "warn").mockImplementation((w) => w);
  listSpy = jest.spyOn(workspacesApi, "list").mockResolvedValue([workspace]);
  createSpy = jest.spyOn(servicesApi, "create").mockResolvedValue(service());
  jest.spyOn(template, "cloneTemplate").mockImplementation((p) => fakeClone(p));
  jest.spyOn(template, "initGitRepo").mockImplementation(() => {
    /* no git */
  });
  jest
    .spyOn(gitHooks, "installCoAuthorHook")
    .mockReturnValue({ installed: false } as ReturnType<
      typeof gitHooks.installCoAuthorHook
    >);
  jest
    .spyOn(
      Init.prototype as unknown as { postSetup: () => Promise<void> },
      "postSetup"
    )
    .mockResolvedValue();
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
  restoreTty(process.stdin, stdinTty);
  restoreTty(process.stdout, stdoutTty);
  fs.rmSync(work, { recursive: true, force: true });
});

const storageSchema = {
  version: 2,
  rootFolder: "src",
  entities: [],
  relationships: [],
  storage: { buckets: [{ name: "invoices", public: false, versioning: true }] },
};

const readJson = (file: string) => JSON.parse(fs.readFileSync(file).toString());

describe("apso init with APSO_TOKEN", () => {
  test("[261.1] creates a project with apso init when APSO_TOKEN is set", async () => {
    process.env.APSO_TOKEN = "tok-261";

    const error = await run(["--name", "my-api", "--language", "typescript"]);

    expect(error).toBeNull();
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith("7", { name: "my-api" });
    expect(Init.prototype.log).toHaveBeenCalledWith(expect.stringContaining("apso generate --adopt"));
    expect(
      readJson(path.join(process.cwd(), "my-api", ".apso", "link.json"))
        .serviceId
    ).toBe("42");
  });

  test("[261.2] writes serviceName, serviceId and workspaceId into .apsorc after apso init", async () => {
    process.env.APSO_TOKEN = "tok-261";
    createSpy.mockResolvedValue(service({ name: "My API" }));

    const error = await run(["--name", "my-api", "--language", "typescript"]);

    expect(error).toBeNull();
    const apsorc = readJson(path.join(process.cwd(), "my-api", ".apsorc"));
    expect(Object.keys(apsorc).slice(0, 4)).toEqual([
      "version",
      "serviceName",
      "serviceId",
      "workspaceId",
    ]);
    expect(apsorc.serviceName).toBe("my-api");
    expect(apsorc.serviceId).toBe("42");
    expect(apsorc.workspaceId).toBe("7");
  });

  test("[261.7] keeps APSO_TOKEN off disk after apso init", async () => {
    process.env.APSO_TOKEN = "tok-261-secret";

    const error = await run(["--name", "my-api", "--language", "typescript"]);

    expect(error).toBeNull();
    expect(fs.existsSync(credentialsPath)).toBe(false);
    for (const file of [
      ...listFiles(path.join(process.cwd(), "my-api")),
      ...listFiles(configDir),
    ]) {
      expect(fs.readFileSync(file, "utf8")).not.toContain("tok-261-secret");
    }
  });

  test("[261.12] keeps the --schema entities and adds identity on apso init --schema", async () => {
    process.env.APSO_TOKEN = "tok-261";
    const imported = path.join(work, "imported.apsorc");
    fs.writeFileSync(
      imported,
      JSON.stringify({
        version: 2,
        rootFolder: "src",
        entities: [
          { name: "Invoice", fields: [{ name: "total", type: "integer" }] },
        ],
      })
    );

    const error = await run([
      "--name",
      "my-api",
      "--language",
      "typescript",
      "--schema",
      imported,
    ]);

    expect(error).toBeNull();
    const apsorc = readJson(path.join(process.cwd(), "my-api", ".apsorc"));
    expect(apsorc.entities.map((e: { name: string }) => e.name)).toEqual([
      "Invoice",
    ]);
    expect(apsorc.serviceId).toBe("42");
  });

  test.each([
    ["comments", (json: string) => `// provider-secret-fixture\n${json}`, ""],
    ["INI syntax", () => "version=2\nrootFolder=src\n", ""],
    ["malformed JSON", () => '{"storage":provider-secret-fixture}', ""],
    ["an invalid bucket name", (json: string) => json.replace("invoices", " "), "storage.buckets[0].name"],
    ["an array root", (json: string) => `[${json}]`, ".apsorc must be an object."],
  ])("[461.20] refuses an apso init --schema file with %s", async (_label, content, detail) => {
    process.env.APSO_TOKEN = "tok-461";
    const text = content(JSON.stringify(storageSchema));
    fs.writeFileSync("commented.apsorc", text);

    const error = await run(["--name", "my-api", "--language", "python", "--schema", "commented.apsorc"]);

    expect(error?.message).toContain("--schema commented.apsorc is not a readable .apsorc file.");
    expect(error?.message).toContain(detail);
    // Node cuts the text it quotes, so look for the start of the value.
    expect(error?.message).not.toContain("provider");
    const reported = [telemetry.captureException, telemetry.capturePostHogException, telemetry.track]
      .flatMap((spy) => (spy as jest.Mock).mock.calls.flat())
      .map((value) => (value instanceof Error ? value.stack : JSON.stringify(value)));
    expect(reported.join("\n")).not.toContain("provider-secret");
    expect(listSpy).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
    expect(fs.existsSync("my-api")).toBe(false);
    expect(fs.readFileSync("commented.apsorc", "utf8")).toBe(text);
  });

  test("[461.20] keeps storage and adds identity from a plain JSON apso init --schema file", async () => {
    process.env.APSO_TOKEN = "tok-461";
    fs.writeFileSync("plain.apsorc", JSON.stringify(storageSchema));

    const error = await run(["--name", "my-api", "--language", "python", "--schema", "plain.apsorc"]);

    expect(error).toBeNull();
    expect(readJson(path.join("my-api", ".apsorc"))).toEqual({
      ...storageSchema,
      serviceName: "my-api",
      serviceId: "42",
      workspaceId: "7",
    });
  });

  test("[261.13] writes identity into .apsorc after apso init clones a platform service", async () => {
    process.env.APSO_TOKEN = "tok-261";
    delete process.env.APSO_NONINTERACTIVE;
    setTty(true);
    const shop = service({ id: "55", slug: "shop-api", name: "Shop API" });
    jest
      .spyOn(servicesApi, "list")
      .mockResolvedValue({ data: [shop] } as Awaited<
        ReturnType<typeof servicesApi.list>
      >);
    jest
      .spyOn(inquirer, "prompt")
      .mockResolvedValueOnce({ action: "clone" })
      .mockResolvedValueOnce({ workspace })
      .mockResolvedValueOnce({ service: shop });

    const error = await run([]);

    expect(error).toBeNull();
    const apsorc = readJson(path.join(process.cwd(), "shop-api", ".apsorc"));
    expect(apsorc.serviceName).toBe("shop-api");
    expect(apsorc.serviceId).toBe("55");
    expect(apsorc.workspaceId).toBe("7");
    expect(createSpy).not.toHaveBeenCalled();
  });
});

describe("apso init without valid credentials", () => {
  test("[261.4] refuses apso init without a login and without APSO_TOKEN", async () => {
    const error = await run(["--name", "my-api", "--language", "typescript"]);

    expect(error).not.toBeNull();
    expect(error?.message).toContain("apso login");
    expect(error?.message).toContain("APSO_TOKEN");
    expect(listSpy).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(process.cwd(), "my-api"))).toBe(false);
  });

  test("[261.5] rejects the removed --skip-platform flag on apso init", async () => {
    process.env.APSO_TOKEN = "tok-261";

    const error = await run([
      "--name",
      "my-api",
      "--language",
      "typescript",
      "--skip-platform",
    ]);

    expect(error).not.toBeNull();
    expect(error?.message).toContain("--skip-platform");
    expect(createSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(process.cwd(), "my-api"))).toBe(false);
  });

  test.each([
    ["not set", undefined],
    ['"   "', "   "],
  ])(
    "[261.6] creates no project directory when the saved token expired and APSO_TOKEN is %s",
    async (_label, token) => {
      fs.writeFileSync(
        credentialsPath,
        JSON.stringify({
          tokens: {
            accessToken: "old",
            refreshToken: "old-r",
            expiresAt: "2020-01-01T00:00:00.000Z",
            tokenType: "Bearer",
          },
          user: { id: "u-1", email: "u1@example.com" },
          updatedAt: "2020-01-01T00:00:00.000Z",
          cliVersion: "1.0.0",
        })
      );
      if (token !== undefined) process.env.APSO_TOKEN = token;

      const error = await run(["--name", "my-api", "--language", "typescript"]);

      expect(error).not.toBeNull();
      expect(error?.message).toContain("apso login");
      expect(fs.existsSync(path.join(process.cwd(), "my-api"))).toBe(false);
      expect(createSpy).not.toHaveBeenCalled();
    }
  );

  test("[261.15] does not refresh, write or clear credentials when the server rejects APSO_TOKEN", async () => {
    listSpy.mockRestore();
    const saved = JSON.stringify({
      tokens: {
        accessToken: "u1-access",
        refreshToken: "u1-refresh",
        expiresAt: "2099-01-01T00:00:00.000Z",
        tokenType: "Bearer",
      },
      user: { id: "u-1", email: "u1@example.com" },
      updatedAt: "2026-01-01T00:00:00.000Z",
      cliVersion: "1.0.0",
    });
    fs.writeFileSync(credentialsPath, saved);
    process.env.APSO_TOKEN = "tok-bad";
    const urls: string[] = [];
    jest.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      urls.push(String(input));
      return new Response(
        JSON.stringify({ statusCode: 401, message: "Unauthorized" }),
        {
          status: 401,
          headers: { "content-type": "application/json" },
        }
      );
    });

    const error = await run(["--name", "my-api", "--language", "typescript"]);

    expect(error).not.toBeNull();
    expect(error?.message).toContain("APSO_TOKEN");
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter((u) => u.includes("/api/auth/cli/refresh"))).toEqual([]);
    expect(fs.readFileSync(credentialsPath, "utf8")).toBe(saved);
    for (const file of listFiles(configDir)) {
      expect(fs.readFileSync(file, "utf8")).not.toContain("tok-bad");
    }
    expect(createSpy).not.toHaveBeenCalled();
  });

  test("[261.17] registers no service when the apso init target directory exists", async () => {
    process.env.APSO_TOKEN = "tok-261";
    fs.mkdirSync(path.join(process.cwd(), "my-api"));

    const error = await run(["--name", "my-api", "--language", "typescript"]);

    expect(error).not.toBeNull();
    expect(error?.message).toContain("my-api");
    expect(createSpy).not.toHaveBeenCalled();
  });
});

describe("identity write recovery", () => {
  test("[385.4] completes initialization and warns when the identity write is denied", async () => {
    process.env.APSO_TOKEN = "tok-261";
    const write = fs.writeFileSync;
    let failures = 0;
    const identityFile = path.join(process.cwd(), "my-api", ".apsorc");
    jest
      .spyOn(fs, "writeFileSync")
      .mockImplementation((file, data, options) => {
        if (
          path.resolve(String(file)) === identityFile &&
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

    const error = await run(["--name", "my-api", "--language", "typescript"]);

    expect(error).toBeNull();
    expect(process.exitCode).toBeUndefined();
    expect(failures).toBe(1);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith("7", { name: "my-api" });
    expect(
      readJson(path.join(process.cwd(), "my-api", ".apso", "link.json"))
        .serviceId
    ).toBe("42");
    const warning = jest
      .mocked(Init.prototype.warn)
      .mock.calls.flat()
      .map(String)
      .join("\n");
    for (const value of [
      "serviceName",
      "my-api",
      "serviceId",
      "42",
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
    expect(
      jest.mocked(Init.prototype.log).mock.calls.flat().join("\n")
    ).toContain("Project created at");
  });
});
