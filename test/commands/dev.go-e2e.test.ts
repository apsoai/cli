import { expect, describe, test } from "@jest/globals";
import { ChildProcess, execFileSync, spawn } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";

// End-to-end check for scenario [352.2].
// This test clones apsoai/service-template-go over the network, installs
// pglite-server, runs `go mod tidy` and `apso dev`, and requests GET /health.
// Opt in with:
//   APSO_DEV_GO_E2E=1 npx jest test/commands/dev.go-e2e.test.ts
const runGoE2e = process.env.APSO_DEV_GO_E2E === "1";
const repoRoot = path.join(__dirname, "../..");
const cliBin = path.join(repoRoot, "bin/run");
// apso init registers a service and needs a login, so the project is made offline (apsoai/cli#261).
const newTestProject = path.join(repoRoot, "scripts/new-test-project.mjs");
const distDev = path.join(repoRoot, "dist/commands/dev.js");

const getFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate a TCP port.")));
        return;
      }
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(address.port);
      });
    });
  });

const waitForPort = (
  port: number,
  timeoutMs: number,
  isExited: () => boolean,
  getOutput: () => string
): Promise<void> =>
  new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const attempt = (): void => {
      if (isExited()) {
        reject(
          new Error(`Process exited before port ${port} opened.\n${getOutput()}`)
        );
        return;
      }
      const socket = net.createConnection({ port, host: "127.0.0.1" }, () => {
        socket.destroy();
        resolve();
      });
      socket.on("error", () => {
        socket.destroy();
        if (Date.now() >= deadline) {
          reject(
            new Error(
              `Port ${port} did not open within ${timeoutMs}ms.\n${getOutput()}`
            )
          );
          return;
        }
        setTimeout(attempt, 250);
      });
    };
    attempt();
  });

const waitForHealth = (
  url: string,
  timeoutMs: number,
  isExited: () => boolean,
  getOutput: () => string
): Promise<{ status: number; body: Record<string, unknown> }> =>
  new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const retry = (): void => {
      if (Date.now() >= deadline) {
        reject(
          new Error(
            `${url} did not return 200 within ${timeoutMs}ms.\n${getOutput()}`
          )
        );
        return;
      }
      setTimeout(attempt, 500);
    };
    const attempt = (): void => {
      if (isExited()) {
        reject(
          new Error(`apso dev exited before ${url} responded.\n${getOutput()}`)
        );
        return;
      }
      fetch(url)
        .then(async (response) => {
          if (!response.ok) {
            retry();
            return;
          }
          const body = (await response.json()) as Record<string, unknown>;
          resolve({ status: response.status, body });
        })
        .catch(() => {
          // Server is still compiling or starting.
          retry();
        });
    };
    attempt();
  });

const stopProcess = async (child: ChildProcess | undefined): Promise<void> => {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const killGroup = (signal: NodeJS.Signals): void => {
    try {
      if (process.platform !== "win32" && child.pid) {
        process.kill(-child.pid, signal);
        return;
      }
    } catch {
      // Fall back to killing the child handle directly.
    }
    try {
      child.kill(signal);
    } catch {
      // Process already exited.
    }
  };

  const exited = new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      killGroup("SIGKILL");
    }, 5000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });

  killGroup("SIGTERM");
  await exited;
};

const runCmd = (
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): void => {
  execFileSync(cmd, args, { cwd, env, stdio: "pipe" });
};

(runGoE2e ? describe : describe.skip)("apso dev Go end-to-end", () => {
  test(
    "[352.2] serves GET /health with status 200 on a new Go project",
    async () => {
      if (!fs.existsSync(distDev)) {
        throw new Error("dist/commands/dev.js is missing. Run npm run build first.");
      }

      const cliEnv: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_ENV: "production",
      };
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-dev-e2e-"));
      const appDir = path.join(tempDir, "app-go");
      let pgliteProcess: ChildProcess | undefined;
      let devProcess: ChildProcess | undefined;

      try {
        runCmd(
          process.execPath,
          [newTestProject, "--name", "app-go", "--language", "go"],
          tempDir,
          cliEnv
        );

        const apsorcPath = path.join(appDir, ".apsorc");
        // eslint-disable-next-line unicorn/prefer-json-parse-buffer -- JSON.parse's TS type requires a string, not a Buffer
        const apsorc = JSON.parse(fs.readFileSync(apsorcPath, "utf8"));
        apsorc.entities = [
          {
            name: "Widget",
            created_at: true,
            updated_at: true,
            fields: [{ name: "title", type: "text" }],
          },
        ];
        fs.writeFileSync(apsorcPath, JSON.stringify(apsorc, null, 2) + "\n");

        runCmd(process.execPath, [cliBin, "generate"], appDir, cliEnv);
        runCmd("go", ["mod", "tidy"], appDir, cliEnv);
        runCmd("npm", ["install"], appDir, cliEnv);

        const docsPath = path.join(appDir, "docs", "docs.go");
        expect(fs.existsSync(docsPath)).toBe(false);

        const pgPort = await getFreePort();
        const httpPort = await getFreePort();
        const databaseUrl = `postgres://postgres:postgres@127.0.0.1:${pgPort}/postgres?sslmode=disable`;

        // Use free ports so host services on 3000 and 5432 do not block the test.
        const envPath = path.join(appDir, ".env");
        const existingEnv = fs.existsSync(envPath)
          ? fs.readFileSync(envPath, "utf8")
          : "";
        const filteredLines = existingEnv
          .split("\n")
          .filter(
            (line) =>
              !line.startsWith("DATABASE_TYPE=") &&
              !line.startsWith("DATABASE_URL=") &&
              !line.startsWith("PORT=") &&
              !line.startsWith("DATABASE_SYNC=")
          );
        filteredLines.push(
          "DATABASE_TYPE=postgres",
          `DATABASE_URL=${databaseUrl}`,
          "DATABASE_SYNC=true",
          `PORT=${httpPort}`
        );
        fs.writeFileSync(envPath, filteredLines.join("\n").trim() + "\n");

        let pgOutput = "";
        const pgliteBin = path.join(appDir, "node_modules", ".bin", "pglite-server");
        pgliteProcess = spawn(pgliteBin, ["--port", String(pgPort)], {
          cwd: appDir,
          env: cliEnv,
          detached: process.platform !== "win32",
        });
        pgliteProcess.stdout?.on("data", (chunk: Buffer) => {
          pgOutput += chunk.toString();
        });
        pgliteProcess.stderr?.on("data", (chunk: Buffer) => {
          pgOutput += chunk.toString();
        });
        await waitForPort(
          pgPort,
          30_000,
          () => pgliteProcess?.exitCode !== null,
          () => pgOutput.slice(-3000)
        );

        let devOutput = "";
        devProcess = spawn(process.execPath, [cliBin, "dev"], {
          cwd: appDir,
          env: {
            ...cliEnv,
            DATABASE_URL: databaseUrl,
            DATABASE_SYNC: "true",
            PORT: String(httpPort),
          },
          detached: process.platform !== "win32",
        });
        devProcess.stdout?.on("data", (chunk: Buffer) => {
          devOutput += chunk.toString();
        });
        devProcess.stderr?.on("data", (chunk: Buffer) => {
          devOutput += chunk.toString();
        });

        const health = await waitForHealth(
          `http://127.0.0.1:${httpPort}/health`,
          120_000,
          () => devProcess?.exitCode !== null,
          () => devOutput.slice(-3000)
        );

        expect(fs.existsSync(docsPath)).toBe(true);
        expect(health.status).toBe(200);
        expect(health.body.status).toBe("ok");
      } finally {
        await stopProcess(devProcess);
        await stopProcess(pgliteProcess);
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
    240_000
  );
});
