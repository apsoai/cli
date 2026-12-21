import { Flags } from "@oclif/core";
import { spawn, execSync, ChildProcess } from "child_process";
import * as fs from "fs";
import * as path from "path";
import shell from "shelljs";
import BaseCommand from "../lib/base-command";
import { ensureDevKey } from "../lib/utils/template";

export default class Dev extends BaseCommand {
  static description =
    "Start the local development server. Detects project language and database type from .apsorc and .env.";

  static examples = [
    `$ apso dev`,
    `$ apso dev --docker`,
    `$ apso dev --docker --build`,
  ];

  static flags = {
    docker: Flags.boolean({
      description: "Use Docker Compose instead of the native dev stack",
      default: false,
    }),
    detach: Flags.boolean({
      char: "d",
      description: "Run containers in the background (Docker mode only)",
      default: false,
    }),
    build: Flags.boolean({
      description: "Rebuild images before starting (Docker mode only)",
      default: false,
    }),
  };

  private children: ChildProcess[] = [];

  /** Set on the service: the local flag and the development API key. */
  private devEnv: Record<string, string> = {};

  private cleanup = (): void => {
    for (const child of this.children) {
      child.kill("SIGTERM");
    }
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(Dev);

    // Every generated service refuses requests without a key or a signed-in
    // user. A project cloned from git has no .env key, so create one.
    const created = process.env.APSO_API_KEY
      ? undefined
      : ensureDevKey(process.cwd());
    if (created)
      this.log(
        `Created a development API key in .env. Send it in the x-api-key header:\n  ${created}`
      );
    // Python and Go services do not read .env themselves.
    const key = process.env.APSO_API_KEY ?? this.readEnvValue("APSO_API_KEY");
    this.devEnv = { APSO_LOCAL: "1", ...(key ? { APSO_API_KEY: key } : {}) };

    if (flags.docker) {
      return this.runDocker(flags);
    }

    const language = this.detectLanguage();
    const databaseType = this.readDatabaseType();

    this.log(`Detected language: ${language}`);
    this.log(`Database type: ${databaseType}`);

    // Set up signal forwarding for clean shutdown
    process.on("SIGINT", this.cleanup);
    process.on("SIGTERM", this.cleanup);

    try {
      switch (language) {
        case "typescript":
          await this.runTypeScript();
          break;
        case "python":
          await this.runPython(databaseType);
          break;
        case "go":
          await this.runGo(databaseType);
          break;
        default:
          this.error(
            `Unsupported language: ${language}. Supported: typescript, python, go.`
          );
      }
    } finally {
      process.removeListener("SIGINT", this.cleanup);
      process.removeListener("SIGTERM", this.cleanup);
    }
  }

  /**
   * TypeScript: run `npm run dev` which reads DATABASE_TYPE from .env.
   * PGlite is handled natively by the NestJS app -- no sidecar needed.
   *
   * Prefer the `dev` script, but fall back to `start:dev` for templates that
   * only define the latter (e.g. the v1 service template). See apsoai/cli#102.
   */
  private async runTypeScript(): Promise<void> {
    const script = this.resolveNpmScript(["dev", "start:dev"]);
    if (!script) {
      this.error(
        'No "dev" or "start:dev" script found in package.json.\n' +
          "Make sure you are in an Apso TypeScript project root."
      );
    }
    this.log(`Starting TypeScript dev server (npm run ${script})...`);
    await this.spawnAndWait("npm", ["run", script], this.devEnv);
  }

  /**
   * Return the first script from `candidates` that exists in the local
   * package.json. If package.json is missing or unparseable, fall back to the
   * first candidate so behavior is unchanged when we cannot inspect it.
   */
  private resolveNpmScript(candidates: string[]): string | undefined {
    const pkgPath = path.resolve("package.json");
    if (!fs.existsSync(pkgPath)) return candidates[0];
    try {
      // eslint-disable-next-line unicorn/prefer-json-parse-buffer -- JSON.parse's TS type requires a string, not a Buffer
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const scripts = (pkg.scripts || {}) as Record<string, unknown>;
      return candidates.find((c) => typeof scripts[c] === "string");
    } catch {
      return candidates[0];
    }
  }

  /**
   * Python: if pglite, start the pglite-server sidecar first, then uvicorn.
   */
  private async runPython(databaseType: string): Promise<void> {
    if (databaseType === "pglite") {
      this.log("Starting PGlite sidecar...");
      await this.ensureNodeModules();
      this.spawnBackground("npm", ["run", "db"]);
      // Give the sidecar a moment to bind the port
      await this.waitForPort(5432, 10_000);
    }

    this.log("Starting Python dev server...");
    await this.spawnAndWait("uvicorn", [
      "app.main:app",
      "--reload",
      "--host",
      "0.0.0.0",
      "--port",
      this.readEnvValue("PORT") || "3000",
    ], this.devEnv);
  }

  /**
   * Go: generate missing Swagger docs, start pglite if needed, then go run.
   */
  private async runGo(databaseType: string): Promise<void> {
    await this.ensureGoDocs();

    if (databaseType === "pglite") {
      this.log("Starting PGlite sidecar...");
      await this.ensureNodeModules();
      this.spawnBackground("npm", ["run", "db"]);
      await this.waitForPort(5432, 10_000);
    }

    this.log("Starting Go dev server...");
    await this.spawnAndWait("go", ["run", "cmd/main.go"], this.devEnv);
  }

  /**
   * Generate docs/docs.go for Go projects when missing.
   * cmd/main.go imports app/docs, so this must run before sidecar startup.
   *
   * @returns {Promise<void>} Resolves when docs exist or swag finishes.
   */
  private async ensureGoDocs(): Promise<void> {
    if (fs.existsSync(path.join("docs", "docs.go"))) {
      return;
    }

    const hasSwag = Boolean(shell.which("swag"));
    const cmd = hasSwag ? "swag" : "go";
    const args = hasSwag
      ? ["init", "-g", "cmd/main.go", "-o", "docs"]
      : [
          "run",
          "github.com/swaggo/swag/cmd/swag@latest",
          "init",
          "-g",
          "cmd/main.go",
          "-o",
          "docs",
        ];
    const displayCmd = `${cmd} ${args.join(" ")}`;

    this.log(`Swagger docs (docs/docs.go) not found. Command: ${displayCmd}`);
    try {
      await this.spawnAndWait(cmd, args);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      this.error(
        `Failed to generate Swagger docs (${msg}). Run: ${displayCmd}`
      );
    }
  }

  /**
   * Fallback: run docker compose up (the old behavior).
   */
  private async runDocker(flags: {
    detach: boolean;
    build: boolean;
  }): Promise<void> {
    if (!shell.which("docker")) {
      this.error(
        "Docker is required but not found. Please install Docker and try again.\nhttps://docs.docker.com/get-docker/"
      );
    }

    const composeCmd = this.detectComposeVariant();

    if (!fs.existsSync("docker-compose.yml")) {
      this.error(
        "No docker-compose.yml found in the current directory.\nMake sure you are in an Apso project root."
      );
    }

    const args: string[] = [...composeCmd, "up"];
    if (flags.build) args.push("--build");
    if (flags.detach) args.push("-d");

    this.log(`Running: ${args.join(" ")}`);
    // The templates' docker-compose.yml passes the key and the local flag on
    // to the service's container.
    await this.spawnAndWait(args[0], args.slice(1), {
      AUTH_DISABLED: "true",
      ...this.devEnv,
    });
  }

  // --- Helpers ---

  /**
   * Detect the project language from .apsorc.
   * Falls back to typescript if not specified.
   */
  private detectLanguage(): string {
    const apsorcPath = this.findApsorc();
    if (!apsorcPath) {
      this.log("No .apsorc found, defaulting to typescript.");
      return "typescript";
    }

    try {
      // eslint-disable-next-line unicorn/prefer-json-parse-buffer -- TS types JSON.parse as string-only
      const content = fs.readFileSync(apsorcPath, "utf-8");
      const config = JSON.parse(content);
      return config.language || "typescript";
    } catch {
      this.log("Could not parse .apsorc, defaulting to typescript.");
      return "typescript";
    }
  }

  /**
   * Read DATABASE_TYPE from .env. Defaults to pglite.
   */
  private readDatabaseType(): string {
    return this.readEnvValue("DATABASE_TYPE") || "pglite";
  }

  /**
   * Read a single value from .env.
   */
  private readEnvValue(key: string): string | undefined {
    const envPath = path.resolve(".env");
    if (!fs.existsSync(envPath)) return undefined;

    const content = fs.readFileSync(envPath, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("#") || !trimmed.includes("=")) continue;
      const [k, ...rest] = trimmed.split("=");
      if (k.trim() === key) return rest.join("=").trim();
    }
    return undefined;
  }

  /**
   * Find .apsorc by walking up from cwd.
   */
  private findApsorc(): string | null {
    let dir = process.cwd();
    while (dir !== path.parse(dir).root) {
      const candidate = path.join(dir, ".apsorc");
      if (fs.existsSync(candidate)) return candidate;
      dir = path.dirname(dir);
    }
    return null;
  }

  /**
   * Run `npm install` if node_modules doesn't exist.
   * Needed for the pglite-server sidecar in Python/Go projects.
   */
  private async ensureNodeModules(): Promise<void> {
    if (!fs.existsSync("node_modules")) {
      this.log("Installing pglite-server dependencies...");
      await this.spawnAndWait("npm", ["install"]);
    }
  }

  /**
   * Wait for a TCP port to become reachable.
   */
  private waitForPort(port: number, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const check = () => {
        const net = require("net");
        const sock = net.createConnection({ port, host: "127.0.0.1" }, () => {
          sock.destroy();
          resolve();
        });
        sock.on("error", () => {
          sock.destroy();
          if (Date.now() - start > timeoutMs) {
            reject(
              new Error(`Port ${port} did not become available within ${timeoutMs}ms`)
            );
          } else {
            setTimeout(check, 250);
          }
        });
      };
      check();
    });
  }

  /**
   * Spawn a process in the background and track it for cleanup.
   */
  private spawnBackground(cmd: string, args: string[]): ChildProcess {
    const child = spawn(cmd, args, {
      stdio: "inherit",
      env: { ...process.env },
    });
    this.children.push(child);
    child.on("error", (err) => {
      this.warn(`Background process ${cmd} failed: ${err.message}`);
    });
    return child;
  }

  /**
   * Spawn a process and wait for it to exit.
   */
  private spawnAndWait(
    cmd: string,
    args: string[],
    extraEnv?: Record<string, string>
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        stdio: "inherit",
        env: { ...process.env, ...extraEnv },
      });
      this.children.push(child);

      child.on("close", (code, signal) => {
        this.children = this.children.filter((c) => c !== child);
        if (signal) {
          reject(new Error(`${cmd} terminated by signal ${signal}`));
          return;
        }
        if (code !== 0 && code !== null) {
          reject(new Error(`${cmd} exited with code ${code}`));
          return;
        }
        resolve();
      });

      child.on("error", (err) => {
        this.children = this.children.filter((c) => c !== child);
        reject(new Error(`Failed to start ${cmd}: ${err.message}`));
      });
    });
  }

  /**
   * Detect whether to use `docker compose` (v2) or `docker-compose` (v1).
   */
  private detectComposeVariant(): string[] {
    try {
      execSync("docker compose version", { stdio: "ignore" });
      return ["docker", "compose"];
    } catch {
      if (shell.which("docker-compose")) {
        return ["docker-compose"];
      }
      this.error(
        "Docker Compose is required but not found.\nInstall the Docker Compose plugin or standalone docker-compose.\nhttps://docs.docker.com/compose/install/"
      );
    }
  }
}
