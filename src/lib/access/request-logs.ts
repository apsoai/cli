import { randomUUID } from "crypto";
import { existsSync } from "fs";
import path from "path";
import { setTimeout as delay } from "timers/promises";
// eslint-disable-next-line node/no-missing-import
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
// eslint-disable-next-line node/no-missing-import
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { TargetLanguage } from "../types/generator";
import type { Step } from "../verify";
import type { AccessEntity } from "./cases";

type ReadRoute = Pick<AccessEntity, "route" | "tools">;
const READ_TIMEOUT_MS = 5000;

interface RequestRecord {
  type: string;
  requestId?: string;
  method?: string;
  path?: string;
  status?: number;
  mcpTool?: string;
}

interface ExpectedRead {
  id: string;
  method: "GET" | "POST";
  path: string;
  tool?: string;
  dispatchedPath?: string;
}

export function hasGeneratedRequestLogging(
  projectDir: string,
  rootFolder: string,
  language: TargetLanguage
): boolean {
  if (language === "typescript") return false;
  const file = language === "go" ? "middleware/request_log.go" : "request_logging.py";
  return existsSync(path.join(projectDir, rootFolder, "autogen", file));
}

function requestRecords(stdout: string): RequestRecord[] {
  return stdout.split("\n").slice(0, -1).flatMap((line) => {
    if (!line.startsWith("{")) return [];
    try {
      const record: RequestRecord | null = JSON.parse(line);
      return record?.type === "request" ? [record] : [];
    } catch {
      return [];
    }
  });
}

function belongsToRead(record: RequestRecord, read: ExpectedRead): boolean {
  if (record.requestId === read.id) return true;
  // An in-process tool's GET must not emit a second request record.
  return record.method === "GET" &&
    record.path === (read.dispatchedPath ?? read.path);
}

async function checkRecord(
  read: ExpectedRead,
  response: Response,
  stdout: () => string
): Promise<string | undefined> {
  if (!response.ok) return `The authorized read returned HTTP ${response.status}.`;
  if (response.headers.get("x-request-id") !== read.id)
    return "The response did not return the request ID.";

  const deadline = Date.now() + 2000;
  let records = requestRecords(stdout()).filter((record) => belongsToRead(record, read));
  /* eslint-disable no-await-in-loop */
  while (records.length === 0 && Date.now() < deadline) {
    await delay(20);
    records = requestRecords(stdout()).filter((record) => belongsToRead(record, read));
  }
  /* eslint-enable no-await-in-loop */
  if (records.length !== 1)
    return `Expected one JSON request record, found ${records.length}.`;
  const [record] = records;
  if (record.requestId !== read.id || record.method !== read.method ||
      record.path !== read.path || record.status !== response.status)
    return "The request log did not match the read and its response.";
  if (record.mcpTool !== read.tool)
    return read.tool ? `The request log did not name the ${read.tool} tool.`
      : "The REST request log named an MCP tool.";
  return undefined;
}

async function readStep(name: string, read: () => Promise<string | undefined>): Promise<Step> {
  try {
    const output = await read();
    return { name, ok: output === undefined, output };
  } catch {
    return { name, ok: false, output: "The local authorized read did not complete." };
  }
}

// Check ordinary reads with the local service's fixture key.
export async function accessRequestLogChecks(
  base: string,
  entities: ReadRoute[],
  key: Record<string, string>,
  stdout: () => string
): Promise<Step[]> {
  const [entity] = entities;
  if (!entity) return [];

  const rest = await readStep("request log for authorized REST read", async () => {
    const read: ExpectedRead = { id: randomUUID(), method: "GET", path: entity.route };
    const offset = stdout().length;
    const response = await fetch(`${base}${read.path}?limit=1`, {
      headers: { ...key, "x-request-id": read.id },
      redirect: "error",
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    await response.arrayBuffer();
    return checkRecord(read, response, () => stdout().slice(offset));
  });

  const toolEntity = entities.find((candidate) => candidate.tools.list);
  const tool = toolEntity?.tools.list;
  if (!tool) return [rest];

  const mcp = await readStep("request log for authorized MCP read", async () => {
    const read: ExpectedRead = {
      id: randomUUID(),
      method: "POST",
      path: "/mcp/internal",
      tool,
      dispatchedPath: toolEntity.route,
    };
    let response: Response | undefined;
    let offset = 0;
    const transport = new StreamableHTTPClientTransport(new URL(`${base}${read.path}`), {
      requestInit: { headers: key, redirect: "error" },
      fetch: async (url, init) => {
        const rpc = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        if (rpc?.method !== "tools/call") return fetch(url, init);
        const headers = new Headers(init?.headers);
        headers.set("x-request-id", read.id);
        offset = stdout().length;
        response = await fetch(url, { ...init, headers });
        return response;
      },
    });
    const client = new Client({ name: "apso-access-request-logs", version: "1" });
    try {
      await client.connect(transport, { timeout: READ_TIMEOUT_MS });
      const result = await client.callTool({ name: tool, arguments: { limit: 1 } }, undefined, {
        timeout: READ_TIMEOUT_MS,
      });
      if (result.isError || !response) return "The local MCP read did not succeed.";
      return await checkRecord(read, response, () => stdout().slice(offset));
    } finally {
      await client.close();
    }
  });
  return [rest, mcp];
}
