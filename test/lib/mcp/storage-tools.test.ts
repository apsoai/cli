import { afterEach, expect, jest, test } from "@jest/globals";
// eslint-disable-next-line node/no-missing-import -- SDK subpath export
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
// eslint-disable-next-line node/no-missing-import -- SDK subpath export
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
// eslint-disable-next-line node/no-missing-import -- SDK subpath export
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerStorageTools } from "../../../src/lib/mcp-storage-tools";

const bucket = "6264dc30-276a-4f36-bcec-355c27e69274";
const target = { APSO_STORAGE_TARGET: "staging/1/76/development/acme/" + bucket };
const app = { ...target, APSO_STORAGE_APPLICATION_TOKEN: "app" };
const version = {
  objectId: "efa6a489-184f-48af-a714-bdc5ba875857",
  versionId: "dfc3d0cf-337e-4558-a057-8cb17dce0968",
};
const root =
  "https://api.staging.apso.dev/workspaces/1/services/76/environments/development/tenants/acme/storage/buckets/" +
  bucket +
  "/objects";
const info = { name: "storage-test", version: "1" };
const clients: Client[] = [];
async function connect(env: NodeJS.ProcessEnv) {
  const server = new McpServer(info);
  registerStorageTools(server, env);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client(info);
  clients.push(client);
  await server.connect(a);
  await client.connect(b);
  return client;
}
afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

test("only explicit credentials enable their tools", async () => {
  const server = new McpServer(info);
  const tool = jest.spyOn(server, "tool");
  registerStorageTools(server, {});
  expect(tool).not.toHaveBeenCalled();
  expect(() =>
    registerStorageTools(server, { ...app, APSO_STORAGE_TARGET: "staging/1/76/dev/../" + bucket })
  ).toThrow("Invalid APSO_STORAGE_TARGET");
  const application = await connect(app);
  const { tools } = await application.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual([
    "delete_file",
    "download_file",
    "list_files",
    "upload_file",
  ]);
  const operator = await connect({ ...target, APSO_STORAGE_OPERATOR_TOKEN: "operator" });
  const links = await operator.listTools();
  expect(links.tools.map((t) => t.name)).toEqual(["create_file_link"]);
});

test("MCP uses one target, binary bytes, version-specific requests and separate link authority", async () => {
  const client = await connect({ ...app, APSO_STORAGE_OPERATOR_TOKEN: "operator" });
  const fetch = jest.spyOn(global, "fetch").mockImplementation(async () => new Response("{}"));
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const upload = {
    name: "folder/a b",
    contentBase64: "AP8=",
    mimeType: "application/octet-stream",
    attemptId: bucket,
  };
  await call("upload_file", upload);
  expect(fetch).toHaveBeenCalledWith(
    root + "?name=folder%2Fa+b",
    expect.objectContaining({
      method: "POST",
      redirect: "error",
      body: Buffer.from([0, 255]),
      headers: expect.objectContaining({
        Authorization: "ApsoApplication app",
        "X-File-Size": "2",
        "X-Upload-Attempt-Id": bucket,
      }),
    })
  );
  await call("list_files", { cursor: "a+b" });
  expect(fetch.mock.calls[1][0]).toBe(root + "?limit=50&cursor=a%2Bb");
  fetch.mockResolvedValueOnce(new Response(Buffer.from([0, 255])));
  expect(JSON.stringify(await call("download_file", version))).toContain("AP8=");
  expect(fetch.mock.calls[2][0]).toBe(
    root + "/" + version.objectId + "/versions/" + version.versionId + "/download"
  );
  await call("delete_file", { ...version, confirm: true });
  expect(fetch).toHaveBeenCalledWith(
    root + "/" + version.objectId + "?version=" + version.versionId,
    expect.objectContaining({ method: "DELETE" })
  );
  await call("create_file_link", version);
  expect(fetch).toHaveBeenCalledWith(
    root + "/" + version.objectId + "/links",
    expect.objectContaining({
      body: JSON.stringify({ version: version.versionId, expiresIn: 3600 }),
      headers: expect.objectContaining({ Authorization: "Bearer operator" }),
    })
  );
  await expect(call("delete_file", version)).resolves.toMatchObject({ isError: true });
  await expect(call("upload_file", { ...upload, name: "../file" })).resolves.toMatchObject({ isError: true });
  expect(fetch).toHaveBeenCalledTimes(5);
  fetch.mockResolvedValueOnce(new Response("private details", { status: 403 }));
  const result = await call("list_files", {});
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain("private details");
  fetch.mockResolvedValueOnce(new Response(Buffer.alloc(1024 * 1024 + 1)));
  await expect(call("download_file", version)).resolves.toMatchObject({ isError: true });
});
