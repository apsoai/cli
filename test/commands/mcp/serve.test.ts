import { describe, expect, test } from "@jest/globals";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
// eslint-disable-next-line node/no-missing-import -- eslint-plugin-node cannot resolve package "exports" subpaths
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
// eslint-disable-next-line node/no-missing-import -- eslint-plugin-node cannot resolve package "exports" subpaths
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// apsoai/cli#328: the Background of features/328.feature.
const booking = (expression: string, name = "booking_dates") => ({
  version: 2,
  rootFolder: "src",
  apiType: "Rest",
  entities: [
    { name: "Room", created_at: true, updated_at: true, fields: [{ name: "name", type: "text" }] },
    {
      name: "Booking",
      created_at: true,
      updated_at: true,
      fields: [
        { name: "start_date", type: "date" },
        { name: "end_date", type: "date" },
      ],
      checks: [{ name, expression }],
    },
  ],
  relationships: [{ from: "Booking", to: "Room", type: "ManyToOne" }],
});

const bin = path.join(__dirname, "..", "..", "..", "bin", "dev");

describe("apso mcp serve over stdio", () => {
  test("[328.10] validate_schema refuses schema_json with a check expression that names a missing column", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "apso-mcp-serve-"));
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "mcp", "serve"],
      cwd,
      env: { ...env, APSO_TELEMETRY: "0", DO_NOT_TRACK: "1" },
      stderr: "ignore",
    });
    const client = new Client({ name: "apso-cli-test", version: "0.0.0" });
    await client.connect(transport);
    try {
      const result = (await client.callTool({
        name: "validate_schema",
        arguments: { schema_json: JSON.stringify(booking("finish_date >= start_date")) },
      })) as { isError?: boolean; content: { type: string; text?: string }[] };
      expect(result.isError).toBe(true);
      const text = result.content.map((c) => c.text ?? "").join("\n");
      expect(text).toContain("CHECK_UNKNOWN_COLUMN");
      expect(text).toContain("finish_date");
    } finally {
      await client.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }, 120_000);

  test("scaffold_api imports the Core request type for PostgREST-only projects", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "apso-mcp-serve-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "mcp", "serve"],
      cwd,
      env: { APSO_TELEMETRY: "0", DO_NOT_TRACK: "1" },
      stderr: "ignore",
    });
    const client = new Client({ name: "apso-cli-test", version: "0.0.0" });
    try {
      fs.writeFileSync(path.join(cwd, ".apsorc"), JSON.stringify({
        version: 2,
        rootFolder: "src",
        apiType: "Rest",
        query: { dialects: ["postgrest"] },
        entities: [{ name: "Widget", fields: [{ name: "title", type: "text" }] }],
      }));
      await client.connect(transport);
      const result = await client.callTool({ name: "scaffold_api", arguments: {} });
      expect(result.isError).toBeFalsy();
      const service = fs.readFileSync(path.join(cwd, "src/autogen/Widget/Widget.service.ts"), "utf8");
      expect(service).toContain("import type { ParsedRequestParams } from '@apso/crud-core';");
      expect(service).not.toContain("@apso/crud-request");
    } finally {
      await client.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }, 120_000);
});
