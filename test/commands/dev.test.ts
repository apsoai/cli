import { expect, describe, test, beforeEach, afterEach, jest } from "@jest/globals";
import { ChildProcess, spawn } from "child_process";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import shell from "shelljs";
import Dev from "../../src/commands/dev";

jest.mock("child_process", () => ({
  spawn: jest.fn(),
  execSync: jest.fn(),
}));
jest.mock("shelljs", () => ({
  __esModule: true,
  default: {
    which: jest.fn(),
  },
}));

const SWAG_GO_RUN_ARGS = [
  "run",
  "github.com/swaggo/swag/cmd/swag@latest",
  "init",
  "-g",
  "cmd/main.go",
  "-o",
  "docs",
];
const SWAG_GO_RUN_CMD =
  "go run github.com/swaggo/swag/cmd/swag@latest init -g cmd/main.go -o docs";
const SWAG_LOCAL_ARGS = ["init", "-g", "cmd/main.go", "-o", "docs"];
const GO_SERVER_ARGS = ["run", "cmd/main.go"];

interface SpawnCall {
  cmd: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

const makeFakeChild = (): ChildProcess => {
  const child = new EventEmitter() as ChildProcess;
  child.kill = jest.fn(() => true);
  return child;
};

const writeGoProject = (
  dir: string,
  options: { docsExists?: boolean; databaseType?: string } = {}
): void => {
  fs.writeFileSync(
    path.join(dir, ".apsorc"),
    JSON.stringify({
      version: 2,
      rootFolder: ".",
      language: "go",
      apiType: "Rest",
      entities: [
        {
          name: "Widget",
          created_at: true,
          updated_at: true,
          fields: [{ name: "title", type: "text" }],
        },
      ],
      relationships: [],
    })
  );
  fs.writeFileSync(
    path.join(dir, ".env"),
    `DATABASE_TYPE=${options.databaseType ?? "pglite"}\nAPSO_API_KEY=test-key\n`
  );
  fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true });
  if (options.docsExists) {
    fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "docs", "docs.go"), "package docs\n");
  }
};

describe("apso dev Go Swagger generation", () => {
  const originalCwd = process.cwd();
  const originalApsoLocal = process.env.APSO_LOCAL;
  const originalApsoApiKey = process.env.APSO_API_KEY;
  let tempDir = "";
  let mockedSpawn: jest.MockedFunction<typeof spawn>;
  let mockedWhich: jest.MockedFunction<typeof shell.which>;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-dev-go-"));
    process.chdir(tempDir);
    delete process.env.APSO_LOCAL;
    process.env.APSO_API_KEY = "test-key";

    mockedSpawn = spawn as jest.MockedFunction<typeof spawn>;
    mockedWhich = shell.which as jest.MockedFunction<typeof shell.which>;
    mockedSpawn.mockReset();
    mockedWhich.mockReset();

    jest.spyOn(Dev.prototype, "log").mockImplementation(() => {
      // suppress test output
    });
    jest
      .spyOn(
        Dev.prototype as unknown as { waitForPort: () => Promise<void> },
        "waitForPort"
      )
      .mockResolvedValue();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalApsoLocal === undefined) {
      delete process.env.APSO_LOCAL;
    } else {
      process.env.APSO_LOCAL = originalApsoLocal;
    }
    if (originalApsoApiKey === undefined) {
      delete process.env.APSO_API_KEY;
    } else {
      process.env.APSO_API_KEY = originalApsoApiKey;
    }
    jest.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test("[352.1] generates docs/docs.go with go run and starts the Go dev server when docs/docs.go is absent", async () => {
    writeGoProject(tempDir, { docsExists: false, databaseType: "pglite" });
    mockedWhich.mockReturnValue(null as unknown as shell.ShellString);

    const calls: SpawnCall[] = [];
    const timeline: string[] = [];
    mockedSpawn.mockImplementation(((cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      const child = makeFakeChild();
      const label = `${cmd} ${args.join(" ")}`;
      calls.push({ cmd, args, env: opts?.env });
      timeline.push(`spawn:${label}`);
      if (cmd !== "npm") {
        setImmediate(() => {
          timeline.push(`close:${label}`);
          child.emit("close", 0, null);
        });
      }
      return child;
    }) as unknown as typeof spawn);

    await Dev.run([]);

    expect(calls[0]).toMatchObject({ cmd: "go", args: SWAG_GO_RUN_ARGS });
    expect(calls[0].env?.APSO_LOCAL).toBeUndefined();

    const swagSpawnIdx = timeline.indexOf(`spawn:${SWAG_GO_RUN_CMD}`);
    const swagCloseIdx = timeline.indexOf(`close:${SWAG_GO_RUN_CMD}`);
    const dbSpawnIdx = timeline.indexOf("spawn:npm run db");
    const serverSpawnIdx = timeline.indexOf("spawn:go run cmd/main.go");

    expect(swagSpawnIdx).toBe(0);
    expect(dbSpawnIdx).toBeGreaterThan(swagCloseIdx);
    expect(serverSpawnIdx).toBeGreaterThan(swagCloseIdx);
    expect(calls.find((c) => c.cmd === "go" && c.args[0] === "run" && c.args[1] === "cmd/main.go")).toBeDefined();
  });

  test("[352.3] skips the swag step when docs/docs.go already exists", async () => {
    writeGoProject(tempDir, { docsExists: true, databaseType: "pglite" });
    mockedWhich.mockReturnValue("/usr/local/bin/swag" as unknown as shell.ShellString);

    const calls: SpawnCall[] = [];
    mockedSpawn.mockImplementation(((cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      const child = makeFakeChild();
      calls.push({ cmd, args, env: opts?.env });
      if (cmd !== "npm") {
        setImmediate(() => child.emit("close", 0, null));
      }
      return child;
    }) as unknown as typeof spawn);

    await Dev.run([]);

    expect(calls.some((c) => c.cmd === "swag")).toBe(false);
    expect(
      calls.some(
        (c) =>
          c.cmd === "go" &&
          c.args.some((arg) => arg.includes("github.com/swaggo/swag/cmd/swag@latest"))
      )
    ).toBe(false);
    expect(calls).toContainEqual(
      expect.objectContaining({ cmd: "go", args: GO_SERVER_ARGS })
    );
  });

  test("[352.4] stops apso dev and shows the swag command when the swag step fails", async () => {
    writeGoProject(tempDir, { docsExists: false, databaseType: "pglite" });
    mockedWhich.mockReturnValue(null as unknown as shell.ShellString);

    const calls: SpawnCall[] = [];
    mockedSpawn.mockImplementation(((cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      const child = makeFakeChild();
      calls.push({ cmd, args, env: opts?.env });
      setImmediate(() => child.emit("close", 1, null));
      return child;
    }) as unknown as typeof spawn);

    const error = await Dev.run([]).then(
      () => null,
      (error_: unknown) => error_
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(SWAG_GO_RUN_CMD);
    expect(calls.some((c) => c.cmd === "npm" && c.args.join(" ") === "run db")).toBe(false);
    expect(
      calls.some((c) => c.cmd === "go" && c.args.join(" ") === "run cmd/main.go")
    ).toBe(false);
  });

  test("[352.6] uses the local swag binary when swag is on PATH and docs/docs.go is absent", async () => {
    writeGoProject(tempDir, { docsExists: false, databaseType: "pglite" });
    mockedWhich.mockReturnValue("/usr/local/bin/swag" as unknown as shell.ShellString);

    const calls: SpawnCall[] = [];
    const timeline: string[] = [];
    mockedSpawn.mockImplementation(((cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      const child = makeFakeChild();
      const label = `${cmd} ${args.join(" ")}`;
      calls.push({ cmd, args, env: opts?.env });
      timeline.push(`spawn:${label}`);
      if (cmd !== "npm") {
        setImmediate(() => {
          timeline.push(`close:${label}`);
          child.emit("close", 0, null);
        });
      }
      return child;
    }) as unknown as typeof spawn);

    await Dev.run([]);

    expect(calls[0]).toMatchObject({ cmd: "swag", args: SWAG_LOCAL_ARGS });
    expect(calls[0].env?.APSO_LOCAL).toBeUndefined();
    expect(
      calls.some(
        (c) =>
          c.cmd === "go" &&
          c.args.some((arg) => arg.includes("github.com/swaggo/swag/cmd/swag@latest"))
      )
    ).toBe(false);

    const swagCloseIdx = timeline.indexOf("close:swag init -g cmd/main.go -o docs");
    const serverSpawnIdx = timeline.indexOf("spawn:go run cmd/main.go");
    expect(swagCloseIdx).toBeGreaterThan(-1);
    expect(serverSpawnIdx).toBeGreaterThan(swagCloseIdx);
  });

  test("[352.7] stops apso dev when a signal stops the swag step", async () => {
    writeGoProject(tempDir, { docsExists: false, databaseType: "pglite" });
    mockedWhich.mockReturnValue(null as unknown as shell.ShellString);

    const calls: SpawnCall[] = [];
    mockedSpawn.mockImplementation(((cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      const child = makeFakeChild();
      calls.push({ cmd, args, env: opts?.env });
      setImmediate(() => child.emit("close", null, "SIGTERM"));
      return child;
    }) as unknown as typeof spawn);

    const error = await Dev.run([]).then(
      () => null,
      (error_: unknown) => error_
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(SWAG_GO_RUN_CMD);
    expect((error as Error).message).toContain("SIGTERM");
    expect(calls.some((c) => c.cmd === "npm" && c.args.join(" ") === "run db")).toBe(false);
    expect(
      calls.some((c) => c.cmd === "go" && c.args.join(" ") === "run cmd/main.go")
    ).toBe(false);
  });

  test("[352.8] stops apso dev and removes the child when swag spawn emits an error event", async () => {
    writeGoProject(tempDir, { docsExists: false, databaseType: "pglite" });
    mockedWhich.mockReturnValue(null as unknown as shell.ShellString);

    let capturedChildren: ChildProcess[] | undefined;
    jest.spyOn(Dev.prototype, "error").mockImplementation(function (
      this: unknown,
      input: string | Error
    ): never {
      capturedChildren = [
        ...(this as { children: ChildProcess[] }).children,
      ];
      throw input instanceof Error ? input : new Error(input);
    });

    const calls: SpawnCall[] = [];
    mockedSpawn.mockImplementation(((cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      const child = makeFakeChild();
      calls.push({ cmd, args, env: opts?.env });
      setImmediate(() => child.emit("error", new Error("spawn go ENOENT")));
      return child;
    }) as unknown as typeof spawn);

    const error = await Dev.run([]).then(
      () => null,
      (error_: unknown) => error_
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(SWAG_GO_RUN_CMD);
    expect((error as Error).message).toContain("spawn go ENOENT");
    expect(capturedChildren).toEqual([]);
    expect(calls.some((c) => c.cmd === "npm" && c.args.join(" ") === "run db")).toBe(false);
    expect(
      calls.some((c) => c.cmd === "go" && c.args.join(" ") === "run cmd/main.go")
    ).toBe(false);
  });
});
