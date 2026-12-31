/**
 * The platform storage API in memory, for `apso test access` and for the
 * storage legs of scripts/auth-smoke.mjs (apsoai/cli#485, #511, #512). It follows
 * docs/storage-api-contract.md in apso-platform-server: it checks the
 * application token, the tenant and the grant of each request. It replaces the
 * platform only, never the service.
 */

import * as crypto from "crypto";
import * as http from "http";
import { AddressInfo } from "net";

const WORKSPACE = "11";
const SERVICE = "22";
const ENVIRONMENT = "staging";
const TENANTS = ["default", "org_a", "org_b"];
const GRANTS = ["upload", "write", "list", "download", "remove", "metadata"];
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const BUCKET_PATH = new RegExp(
  `^/workspaces/${WORKSPACE}/services/${SERVICE}/environments/${ENVIRONMENT}/tenants/([^/]+)/storage/buckets/([^/]+)(/.*)$`
);

export interface StubVersion {
  id: string;
  bytes: Buffer;
  mimeType: string;
  createdAt: string;
}

export interface StubFile {
  id: string;
  name: string;
  /** Oldest version first. */
  versions: StubVersion[];
}

export interface StorageStub {
  /** The storage variables of a service that uses the stub: its configuration and a new signing key. */
  env: { APSO_STORAGE_CONFIG: string; APSO_STORAGE_SIGNING_KEY: string };
  /** The storage grants of the service. Remove one to refuse its operation. */
  grants: Set<string>;
  /** Every request received. */
  requests: { method: string; url: string }[];
  /** Remove the files and restore the grants. The recorded requests stay. */
  reset(): void;
  /** Store a new version of a file, in the first bucket if no bucket is named. */
  put(tenant: string, name: string, bytes: Buffer, bucket?: string): StubFile;
  /** The stored file; undefined when it is absent. Reads the first bucket if no bucket is named. */
  file(tenant: string, name: string, bucket?: string): StubFile | undefined;
  close(): void;
}

/** An answer that is not a success. */
class Refusal extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * Read the claims of an application token that a service signed.
 * @param {string | undefined} authorization - The Authorization header
 * @param {crypto.KeyObject} publicKey - The public key of the service environment
 * @returns {object | undefined} The claims, or undefined when the token is not valid
 */
export function applicationClaims(
  authorization: string | undefined,
  publicKey: crypto.KeyObject
): Record<string, any> | undefined {
  const [head, body, signature] = (/^ApsoApplication (\S+)$/.exec(authorization ?? "")?.[1] ?? "").split(".");
  if (!signature) return undefined;
  const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
  const claims = decode(body);
  const signed = crypto.verify(
    "sha256",
    Buffer.from(`${head}.${body}`),
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url")
  );
  const named =
    claims.iss === `apso:service:${SERVICE}:${ENVIRONMENT}` &&
    claims.aud === "apso-storage" &&
    claims.serviceId === SERVICE &&
    claims.environmentId === ENVIRONMENT &&
    typeof claims.sub === "string" &&
    claims.sub !== "";
  const current = Number.isInteger(claims.exp) && claims.exp * 1000 > Date.now();
  return signed && decode(head).alg === "ES256" && named && current ? claims : undefined;
}

const newest = (file: StubFile): StubVersion => file.versions[file.versions.length - 1];

const versionOf = (file: StubFile, version: StubVersion) => ({
  id: version.id,
  objectId: file.id,
  size: version.bytes.length,
  mimeType: version.mimeType,
  createdAt: version.createdAt,
});

const objectOf = (file: StubFile) => {
  const { id: versionId, bytes, mimeType } = newest(file);
  return { id: file.id, name: file.name, versionId, size: bytes.length, mimeType };
};

function page<T>(items: T[], query: URLSearchParams) {
  const start = Number(query.get("cursor") ?? 0);
  const end = start + Number(query.get("limit") ?? 50);
  const hasMore = end < items.length;
  return { items: items.slice(start, end), count: items.length, hasMore, nextCursor: hasMore ? String(end) : null };
}

function find(files: StubFile[], objectId: string): StubFile {
  const file = files.find((f) => f.id === objectId);
  if (!file) throw new Refusal(404, "File not found");
  return file;
}

function findVersion(file: StubFile, versionId: string | null): StubVersion {
  const version = file.versions.find((v) => v.id === versionId);
  if (!version) throw new Refusal(404, "File not found");
  return version;
}

function addVersion(files: StubFile[], name: string, bytes: Buffer, mimeType: string): StubFile {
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
 * @param {string | string[]} buckets - The name of each bucket in .apsorc
 * @param {string[]} tenants - The tenants that the stub accepts
 * @returns {Promise<StorageStub>} The running stub
 */
export async function startStorageStub(buckets: string | string[] = "invoices", tenants = TENANTS): Promise<StorageStub> {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const names = Array.isArray(buckets) ? buckets : [buckets];
  // Bucket name -> bucket ID.
  const ids = new Map(names.map((name): [string, string] => [name, crypto.randomUUID()]));
  // Tenant and bucket ID -> files.
  const stored = new Map<string, StubFile[]>();
  const filesOf = (tenant: string, bucketId?: string) => stored.get(`${tenant}/${bucketId}`);
  const grants = new Set<string>();
  const requests: StorageStub["requests"] = [];

  const reset = () => {
    for (const tenant of tenants) for (const id of ids.values()) stored.set(`${tenant}/${id}`, []);
    for (const grant of GRANTS) grants.add(grant);
  };
  reset();

  const need = (grant: string) => {
    if (!grants.has(grant)) throw new Refusal(403, `Missing grant ${grant}`);
  };

  /** The tenant of a valid application token. */
  const tokenTenant = (authorization?: string): string => {
    let claims;
    try {
      claims = applicationClaims(authorization, publicKey);
    } catch {
      // A token that is not readable is not valid.
    }
    if (!claims) throw new Refusal(401, "Invalid application token");
    return claims.tenantId;
  };

  const upload = (files: StubFile[], name: string | null, headers: http.IncomingHttpHeaders, bytes: Buffer) => {
    const mimeType = headers["x-file-content-type"];
    if (
      !name ||
      typeof mimeType !== "string" ||
      headers["content-type"] !== "application/octet-stream" ||
      Number(headers["x-file-size"]) !== bytes.length ||
      !UUID.test(String(headers["x-upload-attempt-id"]))
    )
      throw new Refusal(400, "Invalid upload metadata");
    need("upload");
    if (files.some((f) => f.name === name)) need("write");
    return { object: objectOf(addVersion(files, name, bytes, mimeType)) };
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
        return { index, operation, success: true, status: 200, objectId, ...(version === "all" ? { version } : { versionId: version }) };
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        return { index, operation, success: false, status: error.status, error: error.message };
      }
    }),
  });

  /** The JSON body of a success, or a version with its bytes for a download. */
  const answer = (req: http.IncomingMessage, body: Buffer): object => {
    const url = new URL(req.url ?? "", "http://stub");
    const [, encodedTenant, bucketId, rest] = BUCKET_PATH.exec(url.pathname) ?? [];
    if (!encodedTenant) throw new Refusal(404, "Not found");
    const tenant = decodeURIComponent(encodedTenant);
    const files = filesOf(tenant, bucketId);
    if (tokenTenant(req.headers.authorization) !== tenant || !files) throw new Refusal(404, "Not found");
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
      const version = findVersion(find(files, objectId), versionId);
      need("download");
      return version;
    }
    throw new Refusal(404, "Not found");
  };

  const server = http.createServer(async (req, res) => {
    requests.push({ method: req.method ?? "", url: req.url ?? "" });
    const send = (status: number, type: string, bytes: Buffer) =>
      res.writeHead(status, { "content-type": type, "content-length": bytes.length }).end(bytes);
    const sendJson = (status: number, json: object) => send(status, "application/json", Buffer.from(JSON.stringify(json)));
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const result = answer(req, Buffer.concat(chunks));
      if ("bytes" in result) {
        const { bytes, mimeType } = result as StubVersion;
        send(200, mimeType, bytes);
      } else sendJson(200, result);
    } catch (error) {
      const statusCode = error instanceof Refusal ? error.status : 500;
      sendJson(statusCode, { statusCode, message: (error as Error).message });
    }
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  return {
    env: {
      APSO_STORAGE_CONFIG: JSON.stringify({
        apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        workspaceId: WORKSPACE,
        serviceId: SERVICE,
        environment: ENVIRONMENT,
        buckets: Object.fromEntries(ids),
      }),
      APSO_STORAGE_SIGNING_KEY: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    },
    grants,
    requests,
    reset,
    put: (tenant, name, bytes, bucket = names[0]) =>
      addVersion(filesOf(tenant, ids.get(bucket))!, name, bytes, "application/octet-stream"),
    file: (tenant, name, bucket = names[0]) => filesOf(tenant, ids.get(bucket))?.find((f) => f.name === name),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
