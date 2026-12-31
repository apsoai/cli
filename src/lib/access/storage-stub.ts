/**
 * The platform storage API in memory, for "apso test access" and the storage
 * legs of scripts/auth-smoke.mjs (apsoai/cli#485, apsoai/cli#511). It follows
 * docs/storage-api-contract.md in apso-platform-server: it checks the
 * application token, the tenant and the grant of each request. It replaces the
 * platform only, never the service.
 */

import * as crypto from "crypto";
import * as http from "http";
import type { AddressInfo } from "net";

const WORKSPACE = "11";
const SERVICE = "22";
const ENVIRONMENT = "staging";
const GRANTS = ["upload", "write", "list", "download", "remove", "metadata"];
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const BUCKET_PATH = new RegExp(
  `^/workspaces/${WORKSPACE}/services/${SERVICE}/environments/${ENVIRONMENT}/tenants/([^/]+)/storage/buckets/([^/]+)(/.*)$`
);

interface StubVersion {
  id: string;
  bytes: Buffer;
  mimeType: string;
  createdAt: string;
}

/** A stored file, oldest version first. */
export interface StubFile {
  id: string;
  name: string;
  versions: StubVersion[];
}

type Claims = Record<string, unknown>;
type Answer = Record<string, unknown> | { bytes: Buffer; mimeType: string };

export interface StorageStub {
  /** The value of APSO_STORAGE_CONFIG for a service with these buckets. */
  config: string;
  /** The grants of the service. Delete one to refuse its requests. */
  grants: Set<string>;
  /** Every request received. */
  requests: { method: string; url: string }[];
  /** Remove the files and restore the grants. */
  reset(): void;
  /** A stored file; undefined when it is absent. */
  file(tenant: string, name: string, bucket?: string): StubFile | undefined;
  /** Store a file with no request, in the first tenant. */
  put(bucket: string, name: string, bytes?: Buffer): StubFile;
  close(): void;
}

/** An answer that is not a success. */
class Refusal extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * The claims of an application token, checked as the platform's
 * verifyMetadataApplication does.
 * @param {string | undefined} authorization - The Authorization header
 * @param {crypto.KeyObject} publicKey - The public key of the service environment
 * @returns {object | undefined} The claims; undefined for a token that the platform refuses
 */
export function applicationClaims(authorization: string | undefined, publicKey: crypto.KeyObject): Claims | undefined {
  const token = /^ApsoApplication (\S+)$/.exec(authorization ?? "")?.[1] ?? "";
  const [head, body, signature] = token.split(".");
  if (!signature) return undefined;
  const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
  const claims = decode(body);
  const signed = crypto.verify(
    "sha256",
    Buffer.from(head + "." + body),
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url")
  );
  const named =
    claims.iss === `apso:service:${SERVICE}:${ENVIRONMENT}` &&
    claims.aud === "apso-storage" &&
    claims.serviceId === SERVICE &&
    claims.environmentId === ENVIRONMENT;
  const current = Number.isInteger(claims.exp) && claims.exp * 1000 > Date.now();
  const user = typeof claims.sub === "string" && claims.sub !== "";
  return signed && decode(head).alg === "ES256" && named && current && user ? claims : undefined;
}

const lastOf = (file: StubFile): StubVersion => file.versions[file.versions.length - 1];
const objectOf = (file: StubFile) => {
  const { id, bytes, mimeType } = lastOf(file);
  return { id: file.id, name: file.name, versionId: id, size: bytes.length, mimeType };
};
const versionOf = (file: StubFile, { id, bytes, mimeType, createdAt }: StubVersion) => ({
  id,
  objectId: file.id,
  size: bytes.length,
  mimeType,
  createdAt,
});

function page<T>(items: T[], query: URLSearchParams) {
  const start = Number(query.get("cursor") ?? 0);
  const end = start + Number(query.get("limit") ?? 50);
  const hasMore = end < items.length;
  return { items: items.slice(start, end), count: items.length, hasMore, nextCursor: hasMore ? String(end) : null };
}

const find = (files: StubFile[], objectId: string): StubFile => {
  const file = files.find((f) => f.id === objectId);
  if (!file) throw new Refusal(404, "File not found");
  return file;
};
const findVersion = (file: StubFile, versionId: string | null): StubVersion => {
  const version = file.versions.find((v) => v.id === versionId);
  if (!version) throw new Refusal(404, "File not found");
  return version;
};

/** Add a version to the file with this name, or a new file. */
function add(files: StubFile[], name: string, bytes: Buffer, mimeType: string): StubFile {
  let file = files.find((f) => f.name === name);
  if (!file) {
    file = { id: crypto.randomUUID(), name, versions: [] };
    files.push(file);
  }
  file.versions.push({ id: crypto.randomUUID(), bytes, mimeType, createdAt: new Date().toISOString() });
  return file;
}

/**
 * Start the stub on 127.0.0.1.
 * @param {Function} readClaims - The claims of a valid application token in an
 *   Authorization header; undefined when the token is not valid
 * @param {object} options - The names of the buckets, and the tenants that the stub accepts
 * @returns {Promise<StorageStub>} The stub: its APSO_STORAGE_CONFIG value and its state
 */
export async function startStorageStub(
  readClaims: (authorization?: string) => Claims | undefined,
  { buckets = ["invoices"], tenants = ["default", "org_a", "org_b"] }: { buckets?: string[]; tenants?: string[] } = {}
): Promise<StorageStub> {
  // Bucket name -> bucket ID.
  const ids = new Map(buckets.map((name) => [name, crypto.randomUUID() as string]));
  // Tenant and bucket ID -> files.
  const stored = new Map<string, StubFile[]>();
  const grants = new Set<string>();
  const requests: StorageStub["requests"] = [];
  const filesOf = (tenant: string, bucket: string): StubFile[] => {
    const files = stored.get(tenant + "/" + bucket);
    if (!files) throw new Refusal(404, "Not found");
    return files;
  };

  const reset = () => {
    for (const tenant of tenants) for (const bucket of ids.values()) stored.set(tenant + "/" + bucket, []);
    for (const grant of GRANTS) grants.add(grant);
  };
  reset();

  const need = (grant: string) => {
    if (!grants.has(grant)) throw new Refusal(403, "Missing grant " + grant);
  };

  /** The tenant of a valid application token. */
  const tokenTenant = (authorization?: string) => {
    let claims;
    try {
      claims = readClaims(authorization);
    } catch {
      // A token that is not readable is not valid.
    }
    if (!claims) throw new Refusal(401, "Invalid application token");
    return claims.tenantId;
  };

  const upload = (files: StubFile[], name: string | null, headers: http.IncomingHttpHeaders, bytes: Buffer) => {
    const mimeType = headers["x-file-content-type"] as string | undefined;
    const valid =
      headers["content-type"] === "application/octet-stream" &&
      Number(headers["x-file-size"]) === bytes.length &&
      UUID.test(String(headers["x-upload-attempt-id"] ?? ""));
    if (!name || !mimeType || !valid) throw new Refusal(400, "Invalid upload metadata");
    need("upload");
    if (files.some((f) => f.name === name)) need("write");
    return { object: objectOf(add(files, name, bytes, mimeType)) };
  };

  const remove = (files: StubFile[], objectId: string, versionId: string | null) => {
    const file = find(files, objectId);
    if (versionId !== "all") findVersion(file, versionId);
    need("remove");
    file.versions = versionId === "all" ? [] : file.versions.filter((v) => v.id !== versionId);
    if (file.versions.length === 0) files.splice(files.indexOf(file), 1);
  };

  /** Each entry has its own status, as in storage-batch.ts of apso-platform-server. */
  const batch = (files: StubFile[], { entries }: { entries: { operation: string; objectId: string; version: string }[] }) => ({
    results: entries.map(({ operation, objectId, version }, index) => {
      try {
        if (operation !== "remove") throw new Refusal(400, "Invalid storage request");
        remove(files, objectId, version);
        const removed = version === "all" ? { version } : { versionId: version };
        return { index, operation, success: true, status: 200, objectId, ...removed };
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        return { index, operation, success: false, status: error.status, error: error.message };
      }
    }),
  });

  /** The JSON body of a success, or { bytes, mimeType } for a download. */
  const answer = (req: http.IncomingMessage, body: Buffer): Answer => {
    const url = new URL(req.url ?? "", "http://stub");
    const [, encodedTenant, bucket, rest] = BUCKET_PATH.exec(url.pathname) ?? [];
    if (!encodedTenant) throw new Refusal(404, "Not found");
    const tenant = decodeURIComponent(encodedTenant);
    if (tokenTenant(req.headers.authorization) !== tenant) throw new Refusal(404, "Not found");
    const files = filesOf(tenant, bucket);
    const query = url.searchParams;
    const [, objectId, action] = /^\/objects(?:\/([^/]+)(\/.*)?)?$/.exec(rest) ?? [];
    const route = req.method + " " + (objectId ? rest.replace(objectId, "{id}") : rest);

    if (route === "POST /batch") return batch(files, JSON.parse(body.toString()));
    if (route === "POST /objects") return upload(files, query.get("name"), req.headers, body);
    if (route === "GET /objects") {
      need("list");
      const { items, ...counts } = page(files.filter((f) => f.name.includes(query.get("filter") ?? "")), query);
      return { objects: items.map((file) => objectOf(file)), ...counts };
    }
    if (route === "GET /objects/{id}") {
      const file = find(files, objectId);
      need("metadata");
      return { object: objectOf(file) };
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
    requests.push({ method: req.method ?? "", url: req.url ?? "" });
    const send = (status: number, type: string, bytes: Buffer) =>
      res.writeHead(status, { "content-type": type, "content-length": bytes.length }).end(bytes);
    const sendJson = (status: number, json: unknown) => send(status, "application/json", Buffer.from(JSON.stringify(json)));
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const result = answer(req, Buffer.concat(chunks));
      if (Buffer.isBuffer(result.bytes)) send(200, String(result.mimeType), result.bytes);
      else sendJson(200, result);
    } catch (error) {
      const statusCode = error instanceof Refusal ? error.status : 500;
      sendJson(statusCode, { statusCode, message: (error as Error).message });
    }
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const idOf = (bucket: string) => ids.get(bucket) ?? "";
  return {
    config: JSON.stringify({
      apiUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
      workspaceId: WORKSPACE,
      serviceId: SERVICE,
      environment: ENVIRONMENT,
      buckets: Object.fromEntries(ids),
    }),
    grants,
    requests,
    reset,
    file: (tenant, name, bucket = buckets[0]) => filesOf(tenant, idOf(bucket)).find((f) => f.name === name),
    put: (bucket, name, bytes = Buffer.from([1])) =>
      add(filesOf(tenants[0], idOf(bucket)), name, bytes, "application/octet-stream"),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
