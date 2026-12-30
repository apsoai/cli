// eslint-disable-next-line node/no-missing-import -- SDK subpath export
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const maxBytes = 1024 * 1024;
const segment = z.string().regex(/^[\w-][\w.-]*$/);
const id = z.string().regex(/^[1-9]\d*$/);
const version = { objectId: z.uuid(), versionId: z.uuid() };

const error = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

async function readBytes(response: Response) {
  const chunks: Buffer[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    let part = await reader.read();
    while (!part.done) {
      const chunk = part.value;
      size += chunk.length;
      if (size > maxBytes) break;
      chunks.push(Buffer.from(chunk));
      // eslint-disable-next-line no-await-in-loop -- Read one chunk at a time to enforce the limit.
      part = await reader.read();
    }
    if (size > maxBytes) {
      await reader.cancel();
      throw new RangeError("File too large");
    }
  }
  return Buffer.concat(chunks);
}

export function registerStorageTools(server: McpServer, env = process.env) {
  if (!env.APSO_STORAGE_TARGET) return;
  // Keep all authority outside the project and the tool arguments.
  const target = z
    .tuple([z.enum(["staging", "prod"]), id, id, segment, segment, z.uuid()])
    .safeParse(env.APSO_STORAGE_TARGET.split("/"));
  if (!target.success) throw new Error("Invalid APSO_STORAGE_TARGET");
  const [platform, workspace, service, environment, tenant, bucket] = target.data;
  const host = platform === "prod" ? "api.apso.dev" : "api.staging.apso.dev";
  const root = `https://${host}/workspaces/${workspace}/services/${service}/environments/${environment}/tenants/${tenant}/storage/buckets/${bucket}/objects`;
  const app = env.APSO_STORAGE_APPLICATION_TOKEN;
  const operator = env.APSO_STORAGE_OPERATOR_TOKEN;
  // Do not pass storage credentials to CLI subprocesses.
  if (env === process.env) {
    delete env.APSO_STORAGE_APPLICATION_TOKEN;
    delete env.APSO_STORAGE_OPERATOR_TOKEN;
  }
  if (!app && !operator) throw new Error("Storage requires an application or operator token");

  async function request(path: string, init: RequestInit = {}, kind: "json" | "download" | "link" = "json") {
    try {
      const response = await fetch(root + path, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: {
          ...init.headers,
          Authorization: kind === "link" ? `Bearer ${operator}` : `ApsoApplication ${app}`,
        },
      });
      if (!response.ok) {
        await response.body?.cancel();
        return error(`Storage returned HTTP ${response.status}.`);
      }
      const bytes = await readBytes(response);
      const data =
        kind === "download"
          ? { contentBase64: bytes.toString("base64"), mimeType: response.headers.get("content-type") }
          : JSON.parse(bytes.toString());
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    } catch (error_) {
      return error(
        error_ instanceof RangeError ? "Storage response exceeds 1 MiB." : "Storage request failed."
      );
    }
  }

  if (app) {
    server.tool(
      "list_files",
      "List current files and version IDs in the configured bucket.",
      {
        limit: z.number().int().min(1).max(1000).default(50),
        cursor: z.string().optional(),
      },
      async ({ limit, cursor }) => {
        const query = new URLSearchParams({ limit: String(limit) });
        if (cursor) query.set("cursor", cursor);
        return request("?" + query);
      }
    );
    server.tool(
      "upload_file",
      "Upload up to 1 MiB. Reuse the same attemptId UUID only for retries of this upload.",
      {
        name: z
          .string()
          .min(1)
          .regex(/^[^\\%\p{Cc}]+$/u)
          .refine((name) => name.split("/").every((s) => s && s !== "." && s !== "..")),
        mimeType: z.string().regex(/^[\w+.-]+\/[\w+.-]+$/),
        contentBase64: z
          .string()
          .max(4 * Math.ceil(maxBytes / 3))
          .base64()
          .refine((value) => Buffer.byteLength(value, "base64") <= maxBytes),
        attemptId: z.uuid(),
      },
      async ({ name, mimeType, contentBase64, attemptId }) => {
        const body = Buffer.from(contentBase64, "base64");
        return request("?" + new URLSearchParams({ name }), {
          method: "POST",
          body,
          headers: {
            "Content-Type": "application/octet-stream",
            "X-File-Content-Type": mimeType,
            "X-File-Size": String(body.length),
            "X-Upload-Attempt-Id": attemptId,
          },
        });
      }
    );
    server.tool(
      "download_file",
      "Read one version as Base64, up to 1 MiB.",
      version,
      async ({ objectId, versionId }) =>
        request(`/${objectId}/versions/${versionId}/download`, {}, "download")
    );
    server.tool(
      "delete_file",
      "Delete only the specified version after user confirmation.",
      { ...version, confirm: z.literal(true) },
      async ({ objectId, versionId }) => request(`/${objectId}?version=${versionId}`, { method: "DELETE" })
    );
  }
  if (operator) {
    server.tool(
      "create_file_link",
      "Create a temporary private file link. Treat the URL as a secret.",
      { ...version, expiresIn: z.number().int().min(1).max(604_800).default(3600) },
      async ({ objectId, versionId, expiresIn }) =>
        request(
          `/${objectId}/links`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ version: versionId, expiresIn }),
          },
          "link"
        )
    );
  }
}
