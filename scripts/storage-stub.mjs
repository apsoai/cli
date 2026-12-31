/**
 * The platform storage API in memory, for the storage-lifecycle leg of
 * auth-smoke.mjs (apsoai/cli#485). It follows docs/storage-api-contract.md in
 * apso-platform-server: it checks the application token, the tenant and the
 * grant of each request. It replaces the platform only, never the service.
 */
import crypto from "node:crypto";
import http from "node:http";

const WORKSPACE = "11";
const SERVICE = "22";
const ENVIRONMENT = "staging";
const BUCKET = "6264dc30-276a-4f36-bcec-355c27e69274";
const TENANTS = ["org_a", "org_b"];
const GRANTS = ["upload", "write", "list", "download", "remove"];
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const BUCKET_PATH = new RegExp(
  `^/workspaces/${WORKSPACE}/services/${SERVICE}/environments/${ENVIRONMENT}/tenants/([^/]+)/storage/buckets/${BUCKET}(/.*)$`
);

/** An answer that is not a success. */
class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Start the stub on 127.0.0.1.
 * @param {object} trust - Who signs the application tokens
 * @param {crypto.KeyObject} trust.publicKey - The ES256 public key
 * @param {string} trust.issuer - The iss claim
 * @param {string} trust.tenantClaim - The path of the tenant claim, such as "app_metadata.org_id"
 * @returns {Promise<object>} The stub: its APSO_STORAGE_CONFIG value and its state
 */
export async function startStorageStub({ publicKey, issuer, tenantClaim }) {
  const stored = new Map();
  const grants = new Set();
  const requests = [];

  /** Remove the files and restore the grants. */
  const reset = () => {
    for (const tenant of TENANTS) stored.set(tenant, []);
    for (const grant of GRANTS) grants.add(grant);
  };
  reset();
  const filesOf = (tenant) => stored.get(tenant);

  const need = (grant) => {
    if (!grants.has(grant)) throw new Refusal(403, `Missing grant ${grant}`);
  };

  /** The tenant of a valid application token. */
  const tokenTenant = (authorization) => {
    try {
      const [head, body, signature] = /^ApsoApplication (\S+)$/.exec(authorization)[1].split(".");
      const decode = (part) => JSON.parse(Buffer.from(part, "base64url").toString());
      const claims = decode(body);
      const valid =
        decode(head).alg === "ES256" &&
        crypto.verify("sha256", Buffer.from(`${head}.${body}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")) &&
        claims.iss === issuer &&
        claims.exp * 1000 > Date.now() &&
        claims.serviceId === SERVICE &&
        claims.environmentId === ENVIRONMENT;
      if (valid) return tenantClaim.split(".").reduce((value, key) => value?.[key], claims);
    } catch {
      // Refused below.
    }
    throw new Refusal(401, "Invalid application token");
  };

  const versionOf = (file, version) => ({ id: version.id, objectId: file.id, size: version.bytes.length, mimeType: version.mimeType, createdAt: version.createdAt });
  const objectOf = (file) => {
    const current = file.versions.at(-1);
    return { id: file.id, name: file.name, versionId: current.id, size: current.bytes.length, mimeType: current.mimeType };
  };

  const page = (items, query) => {
    const start = Number(query.get("cursor") ?? 0);
    const end = start + Number(query.get("limit") ?? 50);
    const hasMore = end < items.length;
    return { items: items.slice(start, end), count: items.length, hasMore, nextCursor: hasMore ? String(end) : null };
  };

  const find = (files, objectId) => {
    const file = files.find((f) => f.id === objectId);
    if (!file) throw new Refusal(404, "File not found");
    return file;
  };
  const findVersion = (file, versionId) => {
    const version = file.versions.find((v) => v.id === versionId);
    if (!version) throw new Refusal(404, "File not found");
    return version;
  };

  const upload = (files, name, headers, bytes) => {
    const mimeType = headers["x-file-content-type"];
    if (!name || !mimeType || headers["content-type"] !== "application/octet-stream" || Number(headers["x-file-size"]) !== bytes.length || !UUID.test(headers["x-upload-attempt-id"] ?? ""))
      throw new Refusal(400, "Invalid upload metadata");
    let file = files.find((f) => f.name === name);
    need("upload");
    if (file) need("write");
    else {
      file = { id: crypto.randomUUID(), name, versions: [] };
      files.push(file);
    }
    file.versions.push({ id: crypto.randomUUID(), bytes, mimeType, createdAt: new Date().toISOString() });
    return { object: objectOf(file) };
  };

  const remove = (files, objectId, versionId) => {
    const file = find(files, objectId);
    if (versionId !== "all") findVersion(file, versionId);
    need("remove");
    file.versions = versionId === "all" ? [] : file.versions.filter((v) => v.id !== versionId);
    if (file.versions.length === 0) files.splice(files.indexOf(file), 1);
  };

  /** Each entry has its own status, as in storage-batch.ts of apso-platform-server. */
  const batch = (files, { entries }) => ({
    results: entries.map(({ operation, objectId, version }, index) => {
      try {
        if (operation !== "remove") throw new Refusal(400, "Invalid storage request");
        remove(files, objectId, version);
        return { index, operation, success: true, status: 200, objectId, ...(version === "all" ? { version } : { versionId: version }) };
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        return { index, operation, success: false, status: error.status, error: error.message };
      }
    }),
  });

  /** The JSON body of a success, or { bytes, mimeType } for a download. */
  const answer = (req, body) => {
    const url = new URL(req.url, "http://stub");
    const [, encodedTenant, rest] = BUCKET_PATH.exec(url.pathname) ?? [];
    if (!encodedTenant) throw new Refusal(404, "Not found");
    const tenant = decodeURIComponent(encodedTenant);
    if (tokenTenant(req.headers.authorization) !== tenant || !TENANTS.includes(tenant)) throw new Refusal(404, "Not found");
    const files = filesOf(tenant);
    const query = url.searchParams;
    const [, objectId, action] = /^\/objects(?:\/([^/]+)(\/.*)?)?$/.exec(rest) ?? [];
    const route = `${req.method} ${objectId ? rest.replace(objectId, "{id}") : rest}`;

    if (route === "POST /batch") return batch(files, JSON.parse(body.toString()));
    if (route === "POST /objects") return upload(files, query.get("name"), req.headers, body);
    if (route === "GET /objects") {
      need("list");
      const { items, ...counts } = page(files.filter((f) => f.name.includes(query.get("filter") ?? "")), query);
      return { objects: items.map((file) => objectOf(file)), ...counts };
    }
    if (route === "DELETE /objects/{id}") {
      remove(files, objectId, query.get("version"));
      return { success: true };
    }
    if (route === "GET /objects/{id}/versions") {
      const file = find(files, objectId);
      need("list");
      const { items, ...counts } = page([...file.versions].reverse(), query);
      return { versions: items.map((version) => versionOf(file, version)), ...counts };
    }
    const versionId = /^\/versions\/([^/]+)\/download$/.exec(action ?? "")?.[1];
    if (req.method === "GET" && versionId) {
      const { bytes, mimeType } = findVersion(find(files, objectId), versionId);
      need("download");
      return { bytes, mimeType };
    }
    throw new Refusal(404, "Not found");
  };

  const server = http.createServer(async (req, res) => {
    requests.push({ method: req.method, url: req.url });
    const send = (status, type, bytes) => res.writeHead(status, { "content-type": type, "content-length": bytes.length }).end(bytes);
    const sendJson = (status, json) => send(status, "application/json", Buffer.from(JSON.stringify(json)));
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const result = answer(req, Buffer.concat(chunks));
      if (result.bytes) send(200, result.mimeType, result.bytes);
      else sendJson(200, result);
    } catch (error) {
      const statusCode = error instanceof Refusal ? error.status : 500;
      sendJson(statusCode, { statusCode, message: error.message });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    /** The value of APSO_STORAGE_CONFIG for a service with the bucket "invoices". */
    config: JSON.stringify({
      apiUrl: `http://127.0.0.1:${server.address().port}`,
      workspaceId: WORKSPACE,
      serviceId: SERVICE,
      environment: ENVIRONMENT,
      buckets: { invoices: BUCKET },
    }),
    grants,
    /** Every request received, as { method, url }. */
    requests,
    reset,
    /** The stored file { id, name, versions }, oldest version first; undefined when it is absent. */
    file: (tenant, name) => stored.get(tenant).find((f) => f.name === name),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
