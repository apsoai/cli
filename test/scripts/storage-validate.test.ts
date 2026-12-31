/* eslint-disable camelcase -- the MCP tool names have underscores */
import { afterEach, beforeEach, describe, expect, test } from "@jest/globals";
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as http from "http";
import { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";

// The scenarios of features/487.feature. Each test runs the script as an
// operator does, against a stub MCP endpoint on 127.0.0.1. No test calls a
// deployed service.
const root = path.resolve(__dirname, "../..");
const script = path.join(root, "scripts/storage-validate.mjs");
const TOKEN = "caller-token-487";
const PASS = "Production validation: pass";
const FAIL = "Production validation: fail";
const UNAVAILABLE = "Production validation: unavailable";

type Contract = "file ID" | "name";
type Json = Record<string, any>;
type StoredFile = {
  id: string;
  versionId: string;
  name: string;
  content: string;
};
type Received = {
  method: string;
  url: string;
  authorization?: string;
  message?: Json;
};
type StubOptions = {
  contract: Contract;
  serverName: string;
  version: string;
  buckets?: string[];
  tools: string[];
  // Tools that use the arguments of the other contract.
  mixed: string[];
  toolErrors: Record<string, string>;
  rpcErrors: Record<string, string>;
  omit?: string;
  status?: number;
  redirect?: { method: string; to: string };
  onePerPage: boolean;
  changeDownload: (content: string) => string;
};

const ARGUMENTS: Record<Contract, Record<string, string[]>> = {
  "file ID": {
    upload_file: ["bucket", "name", "mimeType", "contentBase64", "attemptId"],
    download_file: ["bucket", "objectId", "versionId"],
    delete_file: ["bucket", "objectId", "versionId"],
  },
  name: {
    upload_file: ["name", "contentType", "content"],
    download_file: ["name"],
    delete_file: ["name", "version"],
  },
};
const FILE_TOOLS = Object.keys(ARGUMENTS.name);

class Stub {
  options: StubOptions = {
    contract: "file ID",
    serverName: "sales-factory-api",
    version: "1.4.2",
    buckets: ["invoices"],
    tools: FILE_TOOLS,
    mixed: [],
    toolErrors: {},
    rpcErrors: {},
    onePerPage: false,
    changeDownload: (content) => content,
  };

  requests: Received[] = [];
  files: StoredFile[] = [];
  uploaded: StoredFile[] = [];
  private server = http.createServer((req, res) => this.answer(req, res));

  async start() {
    await new Promise<void>((resolve) => {
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
  }

  async stop() {
    this.server.closeAllConnections();
    await new Promise((resolve) => {
      this.server.close(resolve);
    });
  }

  get url() {
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/mcp`;
  }

  calls(tool?: string): Json[] {
    return this.requests
      .filter(({ message }) => message?.method === "tools/call")
      .map(({ message }) => message!.params)
      .filter(({ name }) => tool === undefined || name === tool);
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse) {
    let body = "";
    for await (const chunk of req) body += chunk;
    const message: Json | undefined = body ? JSON.parse(body) : undefined;
    this.requests.push({
      method: req.method!,
      url: req.url!,
      authorization: req.headers.authorization,
      message,
    });

    const { status, redirect } = this.options;
    if (redirect?.method === req.method) {
      res.writeHead(307, { location: redirect!.to }).end();
    } else if (status) {
      res.writeHead(status).end(`Refused ${req.headers.authorization}`);
    } else if (req.method !== "POST") {
      res.writeHead(405).end();
    } else if (message?.id === undefined) {
      res.writeHead(202).end();
    } else {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          ...this.reply(message),
        })
      );
    }
  }

  private reply({ method, params }: Json): Json {
    if (method === "initialize") {
      const { serverName: name, version } = this.options;
      return {
        result: {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name, version },
        },
      };
    }

    if (method === "tools/list") return { result: this.list(params?.cursor) };
    if (method !== "tools/call")
      return { error: { code: -32_601, message: "Method not found" } };

    const rpcError = this.options.rpcErrors[params.name];
    if (rpcError) return { error: { code: -32_603, message: rpcError } };
    const toolError = this.options.toolErrors[params.name];
    if (toolError)
      return {
        result: { isError: true, content: [{ type: "text", text: toolError }] },
      };
    try {
      const text = JSON.stringify(this.call(params.name, params.arguments));
      return { result: { content: [{ type: "text", text }] } };
    } catch (error) {
      const text = (error as Error).message;
      return { result: { isError: true, content: [{ type: "text", text }] } };
    }
  }

  private contractOf(tool: string): Contract {
    const { contract, mixed } = this.options;
    if (!mixed.includes(tool)) return contract;
    return contract === "name" ? "file ID" : "name";
  }

  private list(cursor?: string): Json {
    const { buckets, tools, onePerPage } = this.options;
    const all = tools.map((name) => ({
      name,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(
          ARGUMENTS[this.contractOf(name)][name].map((key) => [
            key,
            {
              type: "string",
              ...(key === "bucket" && buckets ? { enum: buckets } : {}),
            },
          ])
        ),
      },
    }));
    if (!onePerPage) return { tools: all };
    const index = Number(cursor ?? 0);
    return {
      tools: [all[index]],
      ...(index + 1 < all.length ? { nextCursor: String(index + 1) } : {}),
    };
  }

  // Like the real services, the stub refuses an argument that it does not know.
  private call(tool: string, args: Json): Json {
    const { contract, omit, changeDownload } = this.options;
    const names = ARGUMENTS[contract][tool];
    if (
      Object.keys(args).sort().join(",") !== [...names].sort().join(",") ||
      names.some((name) => typeof args[name] !== "string")
    )
      throw new Error("Incorrect arguments");

    if (tool === "upload_file") {
      const file = {
        id: randomUUID(),
        versionId: randomUUID(),
        name: args.name,
        content: args.contentBase64 ?? args.content,
      };
      this.files.push(file);
      this.uploaded.push(file);
      const object: Json = {
        id: file.id,
        versionId: file.versionId,
        name: file.name,
      };
      if (omit) delete object[omit];
      return contract === "name" ? object : { object };
    }

    const file = this.files.find((item) =>
      contract === "name"
        ? item.name === args.name
        : item.id === args.objectId && item.versionId === args.versionId
    );
    if (!file) throw new Error("File not found");
    if (tool === "download_file") {
      const content = changeDownload(file.content);
      return contract === "name"
        ? { name: file.name, content }
        : { contentBase64: content, mimeType: "text/plain" };
    }

    if (contract === "name" && args.version !== file.versionId)
      throw new Error("Version not found");
    this.files = this.files.filter((item) => item !== file);
    return { success: true };
  }
}

const section = (report: string, title: string) =>
  report.split(/^## /m).find((part) => part.startsWith(title)) ?? "";

describe("scripts/storage-validate.mjs (apsoai/cli#487)", () => {
  let stub: Stub;
  let second: Stub;
  let dir: string;
  let env: Record<string, string | undefined>;

  beforeEach(async () => {
    stub = new Stub();
    second = new Stub();
    await stub.start();
    await second.start();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apso-storage-validate-"));
    // Only these variables reach the script, so the host cannot change a test.
    env = {
      PATH: process.env.PATH,
      APSO_STORAGE_VALIDATE_URL: stub.url,
      APSO_STORAGE_VALIDATE_TOKEN: TOKEN,
    };
  });

  afterEach(async () => {
    await stub.stop();
    await second.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = (...args: string[]) =>
    new Promise<{
      code: number | null;
      stdout: string;
      stderr: string;
      all: string;
    }>((resolve, reject) => {
      const child = spawn(process.execPath, [script, ...args], {
        cwd: dir,
        env: env as NodeJS.ProcessEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) =>
        resolve({ code, stdout, stderr, all: stdout + stderr })
      );
    });

  const read = (name: string) => fs.readFileSync(path.join(dir, name), "utf8");
  const writeJestResult = (passed: number, failed: number) =>
    fs.writeFileSync(
      path.join(dir, "local.json"),
      JSON.stringify({
        success: failed === 0,
        numPassedTests: passed,
        numFailedTests: failed,
        numPendingTests: 0,
      })
    );

  test.each(["file ID", "name"])(
    "[487.1] uploads and downloads a file and records the service version (%s contract)",
    async (contract) => {
      stub.options.contract = contract as Contract;
      const result = await run();
      expect(result.stdout).toContain(PASS);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Service: sales-factory-api\n");
      expect(result.stdout).toContain("Service version: 1.4.2\n");
      expect(result.stdout).toContain(`Endpoint: ${stub.url}\n`);
      expect(result.stdout).toMatch(
        /^Time: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/m
      );
      for (const step of [
        "Read the service version",
        "Upload a file",
        "Download and compare the file",
        "Delete the uploaded version",
      ])
        expect(result.stdout).toContain(`- ${step}: pass\n`);
      expect(stub.requests.length).toBeGreaterThan(0);
      for (const { authorization } of stub.requests)
        expect(authorization).toBe(`Bearer ${TOKEN}`);

      const [{ arguments: upload }] = stub.calls("upload_file");
      expect(upload.name).toMatch(/^apso-storage-validate\/[\da-f-]{36}\.txt$/);
      expect(upload.mimeType ?? upload.contentType).toBe("text/plain");
      const bytes = Buffer.from(stub.uploaded[0].content, "base64");
      expect(bytes.length).toBeLessThan(1024);
      // The text has a character that is not ASCII.
      expect(bytes.some((byte) => byte > 127)).toBe(true);
    }
  );

  test.each(["file ID", "name"])(
    "[487.2] deletes only the uploaded file version (%s contract)",
    async (contract) => {
      stub.options.contract = contract as Contract;
      stub.files.push({
        id: randomUUID(),
        versionId: randomUUID(),
        name: "keep.pdf",
        content: "a2VlcA==",
      });
      const result = await run();
      expect(result.code).toBe(0);
      const deletes = stub.calls("delete_file");
      expect(deletes).toHaveLength(1);
      expect(
        deletes[0].arguments.versionId ?? deletes[0].arguments.version
      ).toBe(stub.uploaded[0].versionId);
      expect(stub.files.map(({ name }) => name)).toEqual(["keep.pdf"]);
    }
  );

  test("[487.3] exits with an error when the downloaded bytes are different", async () => {
    stub.options.changeDownload = (content) => {
      const bytes = Buffer.from(content, "base64");
      bytes[0] = (bytes[0] + 1) % 256;
      return bytes.toString("base64");
    };
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(FAIL);
    expect(result.stdout).toContain("Download and compare the file: fail");
    expect(result.stdout).toContain("Delete the uploaded version: pass");
    expect(stub.calls("delete_file")).toHaveLength(1);
    expect(stub.files).toEqual([]);
  });

  test.each([
    ["upload_file", "Upload a file", 0],
    ["download_file", "Download and compare the file", 1],
    ["delete_file", "Delete the uploaded version", 1],
  ])(
    "[487.4] exits with an error when %s fails",
    async (tool, step, deletes) => {
      stub.options.toolErrors = { [tool]: "Storage returned HTTP 503." };
      const result = await run();
      expect(result.code).toBe(1);
      expect(result.stdout).toContain(FAIL);
      expect(result.stdout).toContain(
        `${step}: fail (Storage returned HTTP 503.)`
      );
      expect(stub.calls("delete_file")).toHaveLength(deletes);
      const notRun = result.stdout.split(": not run").length - 1;
      expect(notRun).toBe(tool === "upload_file" ? 2 : 0);
      // The operator must look for a file that the script did not delete.
      const { name } = stub.calls("upload_file")[0].arguments;
      expect(result.stdout.includes(name)).toBe(tool !== "download_file");
    }
  );

  test.each([
    ["APSO_STORAGE_VALIDATE_URL", "unset"],
    ["APSO_STORAGE_VALIDATE_URL", "empty"],
    ["APSO_STORAGE_VALIDATE_TOKEN", "unset"],
    ["APSO_STORAGE_VALIDATE_TOKEN", "empty"],
  ])(
    "[487.5] reports production validation as unavailable when %s is %s",
    async (variable, state) => {
      env[variable] = state === "empty" ? "  " : undefined;
      const result = await run();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(UNAVAILABLE);
      expect(result.stdout).toContain(`Reason: ${variable} is not set`);
      expect(result.stdout).not.toContain(PASS);
      expect(result.stdout).not.toContain(FAIL);
      expect(stub.requests).toEqual([]);
    }
  );

  test("[487.6] keeps the caller token out of the report and the output", async () => {
    stub.options.serverName = `api ${TOKEN}`;
    stub.options.version = `1.4.2-${TOKEN}`;
    stub.options.toolErrors = Object.fromEntries(
      // The token crosses the 200 character limit of the cause.
      FILE_TOOLS.map((tool) => [tool, `${"x".repeat(195)}${TOKEN}`])
    );
    const result = await run("--report", "report.md");
    expect(result.code).toBe(1);
    for (const text of [read("report.md"), result.stdout, result.stderr]) {
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain("xcall");
    }

    expect(result.stdout).toContain("Service version: 1.4.2-[redacted]");
  });

  test("[487.7] exits with an error when the service refuses the caller", async () => {
    stub.options.status = 401;
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(
      "Read the service version: fail (HTTP 401)"
    );
    expect(result.stdout).not.toContain("Service version:");
    expect(result.all).not.toContain(TOKEN);
    expect(stub.calls()).toEqual([]);
  });

  test.each([
    "http://service.example.com/mcp",
    "https://user:secret-487@example.com/mcp",
    "https://example.com/mcp?key=secret-487",
    "https://example.com/mcp#secret-487",
    "secret-487",
  ])(
    "[487.8] does not send the token to the unsafe address %s",
    async (url) => {
      env.APSO_STORAGE_VALIDATE_URL = url;
      const result = await run();
      expect(result.code).toBe(1);
      expect(result.stdout).toContain(FAIL);
      // The script refuses the value, so it starts no step and shows no endpoint.
      expect(result.stdout).toContain("Reason: APSO_STORAGE_VALIDATE_URL");
      expect(result.stdout).not.toContain("Endpoint:");
      expect(result.stdout).not.toContain("Read the service version");
      expect(result.all).not.toContain("secret-487");
    }
  );

  test.each([
    ["POST", 1],
    ["GET", 0],
  ])("[487.9] refuses a redirect of a %s request", async (method, code) => {
    stub.options.redirect = { method, to: second.url };
    const result = await run();
    expect(result.code).toBe(code);
    expect(stub.requests.map((request) => request.method)).toContain(method);
    expect(second.requests).toEqual([]);
  });

  test("[487.10] sends no request that changes the service", async () => {
    const result = await run();
    expect(result.code).toBe(0);
    expect(stub.calls().map(({ name }) => name)).toEqual(FILE_TOOLS);
    for (const { method, url, message } of stub.requests) {
      expect(url).toBe("/mcp");
      if (method === "GET") continue;
      expect(method).toBe("POST");
      expect(message!.method).toMatch(
        /^(initialize|notifications\/.+|tools\/list|tools\/call)$/
      );
    }
  });

  test("[487.11] sends no request in CI by default", async () => {
    env.CI = "true";
    const result = await run();
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(UNAVAILABLE);
    expect(result.stdout).toContain("Reason: CI is set");
    expect(stub.requests).toEqual([]);

    const workflows = path.join(root, ".github/workflows");
    for (const file of fs.readdirSync(workflows))
      expect(fs.readFileSync(path.join(workflows, file), "utf8")).not.toContain(
        "storage-validate"
      );
    const { scripts } = JSON.parse(
      fs.readFileSync(path.join(root, "package.json")).toString()
    );
    expect(JSON.stringify(scripts)).not.toContain("storage-validate");
  });

  test("[487.12] shows passed local results apart from an unavailable production validation", async () => {
    env.APSO_STORAGE_VALIDATE_URL = undefined;
    writeJestResult(9, 0);
    const result = await run(
      "--local-results",
      "local.json",
      "--report",
      "report.md"
    );
    expect(result.code).toBe(0);
    const report = read("report.md");
    const local = section(report, "Local results");
    expect(local).toContain("Local results: pass");
    expect(local).toContain("9 passed, 0 failed, 0 skipped");
    expect(section(report, "Production validation")).toContain(UNAVAILABLE);
    expect(result.stdout).toBe(report);
  });

  test.each([
    [8, 1],
    [0, 0],
  ])(
    "[487.13] exits with an error when the local results have %i passed and %i failed tests",
    async (passed, failed) => {
      writeJestResult(passed, failed);
      const result = await run("--local-results", "local.json");
      expect(result.code).toBe(1);
      expect(result.stdout).toContain("Local results: fail");
      expect(result.stdout).toContain(`${failed} failed`);
      expect(result.stdout).toContain(PASS);
    }
  );

  test("[487.14] shows that no local results were supplied", async () => {
    const result = await run();
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Local results: not supplied");
    expect(result.stdout).not.toContain("Local results: pass");
  });

  test("[487.15] uploads no file when the service has no delete tool", async () => {
    stub.options.tools = ["upload_file", "download_file"];
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/Upload a file: fail \(.*delete_file.*\)/);
    expect(stub.calls()).toEqual([]);
  });

  test.each([
    ["name", "versionId"],
    ["file ID", "versionId"],
    ["file ID", "id"],
  ])(
    "[487.16] does not delete a file when the %s upload result has no %s",
    async (contract, field) => {
      stub.options.contract = contract as Contract;
      stub.options.omit = field;
      const result = await run();
      expect(result.code).toBe(1);
      expect(result.stdout).toContain("Upload a file: fail");
      expect(stub.uploaded).toHaveLength(1);
      expect(result.stdout).toContain(stub.uploaded[0].name);
      expect(stub.calls("delete_file")).toEqual([]);
    }
  );

  test.each([
    ["invoices", "", 0, ["invoices"]],
    ["invoices, reports", "reports", 0, ["reports"]],
    ["invoices, reports", "", 1, []],
    ["invoices", "payroll", 1, []],
  ])(
    "[487.17] selects the bucket from '%s' with the selection '%s'",
    async (buckets, selected, code, used) => {
      stub.options.buckets = buckets.split(", ");
      env.APSO_STORAGE_VALIDATE_BUCKET = selected;
      const result = await run();
      expect(result.code).toBe(code);
      expect(
        stub.calls("upload_file").map((call) => call.arguments.bucket)
      ).toEqual(used);
      if (code === 1)
        expect(result.stdout).toMatch(
          /Upload a file: fail \(.*APSO_STORAGE_VALIDATE_BUCKET.*\)/
        );
    }
  );

  test.each([
    [TOKEN],
    ["--token", TOKEN],
    ["--local-results", "missing.json"],
    ["--local-results", "invalid.json"],
  ])(
    "[487.18] refuses the incorrect command arguments %s %s",
    async (...args) => {
      fs.writeFileSync(path.join(dir, "invalid.json"), '{"success":true}');
      const result = await run(
        ...args.filter((arg) => typeof arg === "string")
      );
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("Usage");
      expect(result.stdout).toBe("");
      expect(result.all).not.toContain(TOKEN);
      expect(stub.requests).toEqual([]);
    }
  );

  test("[487.19] refuses a token that a header cannot contain", async () => {
    env.APSO_STORAGE_VALIDATE_TOKEN = `${TOKEN}\r\nX-Admin: 1`;
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(FAIL);
    expect(result.stdout).toContain("Reason: APSO_STORAGE_VALIDATE_TOKEN");
    expect(result.all).not.toContain(TOKEN);
    expect(stub.requests).toEqual([]);
  });

  test("[487.20] exits with an error when the service gives no version", async () => {
    stub.options.version = "";
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("Read the service version: fail");
    expect(result.stdout).not.toContain("Service version:");
    expect(stub.calls()).toEqual([]);
  });

  test("[487.21] keeps service text from adding a result line", async () => {
    const start = `y\n${PASS}\r\n`;
    stub.options.toolErrors = {
      upload_file: start + "y".repeat(500 - start.length),
    };
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stdout).not.toMatch(/^Production validation: pass/m);
    const cause = /Upload a file: fail \((.*)\)$/m.exec(result.stdout)![1];
    expect(cause).toHaveLength(200);
    expect(cause.startsWith(`y ${PASS}`)).toBe(true);
  });

  test("[487.22] exits with an error when the endpoint does not answer", async () => {
    await stub.stop();
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("Read the service version: fail");
    expect(result.all).not.toContain(TOKEN);
    expect(result.all).not.toMatch(/^\s+at /m);
  });

  test("[487.23] exits with an error when the report file cannot be written", async () => {
    const result = await run("--report", "missing-directory/report.md");
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(PASS);
    expect(result.stderr).toContain("report");
  });

  test("[487.24] refuses a bucket selection that the service cannot use", async () => {
    stub.options.contract = "name";
    env.APSO_STORAGE_VALIDATE_BUCKET = "invoices";
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(
      /Upload a file: fail \(.*APSO_STORAGE_VALIDATE_BUCKET.*\)/
    );
    expect(stub.calls()).toEqual([]);
  });

  // Rules of the spec that no scenario has.

  test("reads each page of the tool list", async () => {
    stub.options.onePerPage = true;
    const result = await run();
    expect(result.code).toBe(0);
  });

  test("uploads no file when the tools have arguments of two contracts", async () => {
    stub.options.mixed = ["delete_file"];
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("Upload a file: fail");
    expect(stub.calls()).toEqual([]);
  });

  test("uses the selected bucket when the service gives no bucket list", async () => {
    stub.options.buckets = undefined;
    const absent = await run();
    expect(absent.code).toBe(1);
    expect(stub.calls()).toEqual([]);

    env.APSO_STORAGE_VALIDATE_BUCKET = "invoices";
    const result = await run();
    expect(result.code).toBe(0);
    expect(stub.calls("upload_file")[0].arguments.bucket).toBe("invoices");
  });

  test("refuses a download that is not standard Base64", async () => {
    // Buffer.from ignores the character, so the decoded bytes are the same.
    stub.options.changeDownload = (content) => `*${content}`;
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("Download and compare the file: fail");
    expect(stub.calls("delete_file")).toHaveLength(1);
  });

  test("cleans the message of a JSON-RPC error", async () => {
    stub.options.rpcErrors = { upload_file: `Refused\n${TOKEN}` };
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(
      /Upload a file: fail \(.*Refused \[redacted]\)/
    );
    expect(result.all).not.toContain(TOKEN);
  });
});
