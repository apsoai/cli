#!/usr/bin/env node
/**
 * Validates file storage on one deployed service (apsoai/cli#487).
 *
 * The script connects to the hosted MCP endpoint of the service, uploads one
 * small text file, downloads it, compares the bytes, and deletes the uploaded
 * version. It writes a report that keeps the local test results apart from the
 * production result.
 *
 * Usage: node scripts/storage-validate.mjs [--report <file>] [--local-results <file>]
 *
 *   --report <file>         Also write the report to this file.
 *   --local-results <file>  The output file of "jest --json --outputFile=<file>".
 *
 * Variables:
 *   APSO_STORAGE_VALIDATE_URL     The hosted MCP endpoint, for example
 *                                 https://<service>/mcp. HTTP is permitted only
 *                                 for localhost, 127.0.0.1 and [::1].
 *   APSO_STORAGE_VALIDATE_TOKEN   The token of a signed-in caller of the service.
 *                                 There is no token argument, because other users
 *                                 of a computer can read process arguments.
 *   APSO_STORAGE_VALIDATE_BUCKET  The bucket name. It is necessary only when the
 *                                 service has more than one bucket.
 *
 * Exit codes:
 *   0  No result is "fail". An unavailable production validation is not a failure.
 *   1  The production result or the local result is "fail", or the report file
 *      cannot be written.
 *   2  The arguments are not correct.
 *
 * Limits:
 *   - Run the script against production only with production approval. It does
 *     not deploy, approve or change a service.
 *   - If CI is set, the script sends no request. Clear CI for one approved run.
 *   - The service version is serverInfo.version of the MCP initialization, the
 *     only version that the endpoint supplies. The current templates give a fixed
 *     value, such as 1.0, so it does not always identify a deployment.
 *   - The script does not retry. Each request has a limit of 30 seconds.
 *   - If a run stops before the delete, the file apso-storage-validate/<UUID>.txt
 *     can stay in the bucket.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

const USAGE = `Usage: node scripts/storage-validate.mjs [--report <file>] [--local-results <file>]
The local results file must be the output of "jest --json --outputFile=<file>".
Set the token in APSO_STORAGE_VALIDATE_TOKEN, not in an argument.
`;
const URL_VARIABLE = "APSO_STORAGE_VALIDATE_URL";
const TOKEN_VARIABLE = "APSO_STORAGE_VALIDATE_TOKEN";
const BUCKET_VARIABLE = "APSO_STORAGE_VALIDATE_BUCKET";
const TIMEOUT_MS = 30_000;
const MAX_SERVICE_TEXT = 200;
const MAX_TOOL_PAGES = 100;

const variable = (name) => (process.env[name] ?? "").trim();
const token = variable(TOKEN_VARIABLE);

// ---------- output ----------

const redact = (text) => (token ? text.replaceAll(token, "[redacted]") : text);

/** Makes text from the service safe for one line. The redaction comes before the cut, so no part of the token stays. */
const clean = (text) =>
  Array.from(redact(String(text)).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " "))
    .slice(0, MAX_SERVICE_TEXT)
    .join("")
    .trim();

const writeError = (text) => process.stderr.write(redact(text));

// The default handler prints the error and its stack, which can hold the token.
process.on("uncaughtException", () => {
  writeError("The validation stopped because of an unexpected error.\n");
  process.exit(1);
});

// ---------- input ----------

/** The counts of a Jest JSON result. Throws when the file is not one. */
function readLocalResults(file) {
  const { success, numPassedTests, numFailedTests, numPendingTests } = JSON.parse(fs.readFileSync(file, "utf8"));
  const counts = [numPassedTests, numFailedTests, numPendingTests];
  if (typeof success !== "boolean" || !counts.every((count) => Number.isInteger(count) && count >= 0))
    throw new Error("not a Jest JSON result");
  return { pass: success && numPassedTests > 0, counts };
}

/** The endpoint, or undefined when it is not safe to send the token to the address. */
function parseEndpoint(value) {
  if (/[?#]/.test(value) || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return undefined;
  return url.username || url.password ? undefined : url;
}

// ---------- tool contracts ----------

// The Python and Go services identify a file by its ID. The TypeScript services identify it by its name.
const CONTRACTS = [
  {
    tools: {
      upload_file: ["bucket", "name", "mimeType", "contentBase64", "attemptId"],
      download_file: ["bucket", "objectId", "versionId"],
      delete_file: ["bucket", "objectId", "versionId"],
    },
    hasBucket: true,
    upload: ({ bucket, name, content }) => ({
      bucket,
      name,
      mimeType: "text/plain",
      contentBase64: content,
      attemptId: randomUUID(),
    }),
    uploaded: (result) => result?.object,
    identifiers: ["id", "versionId"],
    download: ({ bucket, id, versionId }) => ({ bucket, objectId: id, versionId }),
    downloaded: (result) => result?.contentBase64,
    remove: ({ bucket, id, versionId }) => ({ bucket, objectId: id, versionId }),
  },
  {
    tools: {
      upload_file: ["name", "contentType", "content"],
      download_file: ["name"],
      delete_file: ["name", "version"],
    },
    hasBucket: false,
    upload: ({ name, content }) => ({ name, contentType: "text/plain", content }),
    uploaded: (result) => result,
    identifiers: ["versionId"],
    download: ({ name }) => ({ name }),
    downloaded: (result) => result?.content,
    remove: ({ name, versionId }) => ({ name, version: versionId }),
  },
];

// ---------- production steps ----------

/** A failure whose message is safe to show. */
class StepError extends Error {}

/** The text of a failure for the report. It never has the body of an HTTP response, an error object or a stack. */
function causeOf(error) {
  if (error instanceof StepError) return error.message;
  if (error instanceof StreamableHTTPError && error.code >= 100 && error.code <= 599) return `HTTP ${error.code}`;
  const timeout = error instanceof McpError && error.code === ErrorCode.RequestTimeout && error.data?.timeout;
  if (timeout || error?.name === "TimeoutError" || error?.name === "AbortError")
    return "The endpoint did not answer in time.";
  if (error instanceof McpError) return clean(error.message);
  // fetch gives a TypeError for a network failure and for a refused redirect.
  if (error instanceof TypeError) return "The request failed because of a network error or a redirect.";
  return "The endpoint gave an unexpected response.";
}

/** Sends one HTTP request with a time limit. A redirect is an error, because it could send the token to a different server. */
function safeFetch(url, init = {}) {
  const limit = AbortSignal.timeout(TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, limit]) : limit;
  return fetch(url, { ...init, redirect: "error", signal });
}

async function listTools(client) {
  const tools = new Map();
  let cursor;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const result = await client.listTools(cursor === undefined ? undefined : { cursor }, { timeout: TIMEOUT_MS });
    for (const tool of result.tools) tools.set(tool.name, tool.inputSchema.properties ?? {});
    cursor = result.nextCursor;
    if (cursor === undefined) return tools;
  }
  throw new StepError("The tool list has too many pages.");
}

async function callTool(client, name, args) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: TIMEOUT_MS });
  const item = result.content?.[0];
  const text = item?.type === "text" ? item.text : "";
  if (result.isError) throw new StepError(clean(text) || `${name} gave an error.`);
  try {
    return JSON.parse(text);
  } catch {
    throw new StepError(`${name} gave a result that is not JSON.`);
  }
}

function selectContract(tools) {
  const absent = Object.keys(CONTRACTS[0].tools).filter((name) => !tools.has(name));
  if (absent.length > 0) throw new StepError(`The service does not have ${absent.join(", ")}.`);
  const contract = CONTRACTS.find((candidate) =>
    Object.entries(candidate.tools).every(([name, args]) => args.every((arg) => Object.hasOwn(tools.get(name), arg)))
  );
  if (!contract) throw new StepError("The arguments of the file tools do not agree with a known contract.");
  return contract;
}

function selectBucket(contract, tools) {
  const selected = variable(BUCKET_VARIABLE);
  if (!contract.hasBucket) {
    if (selected) throw new StepError(`${BUCKET_VARIABLE} is set, but upload_file has no bucket argument.`);
    return undefined;
  }

  const permitted = tools.get("upload_file").bucket?.enum;
  if (!Array.isArray(permitted)) {
    if (!selected) throw new StepError(`Set ${BUCKET_VARIABLE} to the bucket name.`);
    return selected;
  }

  if (!selected && permitted.length === 1) return permitted[0];
  if (!selected) throw new StepError(`Set ${BUCKET_VARIABLE} to one bucket of the service.`);
  if (!permitted.includes(selected)) throw new StepError(`${BUCKET_VARIABLE} is not a bucket of the service.`);
  return selected;
}

/** Does the four steps and returns the lines of the production section. */
async function validate(endpoint) {
  const steps = [
    "Read the service version",
    "Upload a file",
    "Download and compare the file",
    "Delete the uploaded version",
  ].map((name) => ({ name, result: "not run" }));
  const attempt = async (index, work) => {
    try {
      await work();
      steps[index].result = "pass";
      return true;
    } catch (error) {
      steps[index].result = `fail (${causeOf(error)})`;
      return false;
    }
  };

  // The SDK reports an error of the optional GET stream to onerror only, so that error changes no result.
  const client = new Client({ name: "apso-storage-validate", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: safeFetch,
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    reconnectionOptions: {
      initialReconnectionDelay: 1000,
      maxReconnectionDelay: 30_000,
      reconnectionDelayGrowFactor: 1.5,
      maxRetries: 0,
    },
  });

  const id = randomUUID();
  const file = { name: `apso-storage-validate/${id}.txt` };
  const bytes = Buffer.from(`Apso storage validation ✓ ${id}\n`, "utf8");
  let service;
  let contract;
  // True from the upload call until the delete, because a failed upload call can also store the file.
  let fileCanRemain = false;

  try {
    const connected = await attempt(0, async () => {
      await client.connect(transport, { timeout: TIMEOUT_MS });
      const { name, version } = client.getServerVersion() ?? {};
      const cleaned = { name: clean(name ?? ""), version: clean(version ?? "") };
      if (!cleaned.version) throw new StepError("The service gave no version.");
      service = cleaned;
    });

    const uploaded =
      connected &&
      (await attempt(1, async () => {
        const tools = await listTools(client);
        contract = selectContract(tools);
        file.bucket = selectBucket(contract, tools);
        const args = contract.upload({ ...file, content: bytes.toString("base64") });
        fileCanRemain = true;
        const object = contract.uploaded(await callTool(client, "upload_file", args));
        for (const field of contract.identifiers) {
          // A delete without a version can remove all versions of a file.
          if (typeof object?.[field] !== "string" || object[field] === "")
            throw new StepError(`The upload result has no ${field}.`);
          file[field] = object[field];
        }
      }));

    if (uploaded) {
      await attempt(2, async () => {
        const content = contract.downloaded(await callTool(client, "download_file", contract.download(file)));
        if (typeof content !== "string") throw new StepError("The download result has no file content.");
        const received = Buffer.from(content, "base64");
        // Buffer.from ignores incorrect characters, so compare the encoded text also.
        if (received.toString("base64") !== content)
          throw new StepError("The downloaded content is not standard Base64.");
        if (!received.equals(bytes)) throw new StepError("The downloaded bytes are different.");
      });
      const deleted = await attempt(3, () => callTool(client, "delete_file", contract.remove(file)));
      fileCanRemain = !deleted;
    }
  } finally {
    await client.close().catch(() => {});
  }

  const pass = steps.every(({ result }) => result === "pass");
  return {
    result: pass ? "pass" : "fail",
    lines: [
      `Endpoint: ${endpoint.href}`,
      ...(service ? [`Service: ${service.name}`, `Service version: ${service.version}`] : []),
      "",
      ...steps.map(({ name, result }) => `- ${name}: ${result}`),
      ...(fileCanRemain ? ["", `The file ${file.name} can be in the storage of the service. Look for it and delete it.`] : []),
    ],
  };
}

/** The production result. Values that are absent or not correct stop the validation before a request. */
async function productionResult() {
  const stop = (result, reason) => ({ result, lines: [`Reason: ${reason}`] });
  if (!["", "0", "false"].includes(variable("CI"))) return stop("unavailable", "CI is set");
  for (const name of [URL_VARIABLE, TOKEN_VARIABLE])
    if (!variable(name)) return stop("unavailable", `${name} is not set`);

  const endpoint = parseEndpoint(variable(URL_VARIABLE));
  if (!endpoint)
    return stop("fail", `${URL_VARIABLE} must be an HTTPS URL without credentials, a query or a fragment`);
  if (!/^[!-~]+$/.test(token))
    return stop("fail", `${TOKEN_VARIABLE} has a character that an HTTP header cannot contain`);
  return validate(endpoint);
}

// ---------- report ----------

async function main() {
  let options;
  let local;
  try {
    options = parseArgs({ options: { report: { type: "string" }, "local-results": { type: "string" } } }).values;
    if (options.report === "") throw new Error("no report file");
    if (options["local-results"] !== undefined) local = readLocalResults(options["local-results"]);
  } catch {
    // The incorrect argument can be a token, so do not print it.
    writeError(USAGE);
    return 2;
  }

  const time = new Date().toISOString();
  const production = await productionResult();
  const localResult = local ? (local.pass ? "pass" : "fail") : "not supplied";
  const report = redact(
    [
      "# Hosted storage validation",
      "",
      `Time: ${time}`,
      "",
      "## Local results",
      "",
      `Local results: ${localResult}`,
      ...(local
        ? [`Tests: ${local.counts[0]} passed, ${local.counts[1]} failed, ${local.counts[2]} skipped`]
        : []),
      "",
      "## Production validation",
      "",
      `Production validation: ${production.result}`,
      ...production.lines,
      "",
    ].join("\n")
  );

  process.stdout.write(report);
  let code = production.result === "fail" || localResult === "fail" ? 1 : 0;
  if (options.report !== undefined) {
    try {
      fs.writeFileSync(options.report, report);
    } catch {
      writeError("The report file cannot be written.\n");
      code = 1;
    }
  }

  return code;
}

process.exitCode = await main();
