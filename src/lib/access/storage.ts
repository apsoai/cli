/**
 * The storage policy cases (R36 to R38) for a local run, and the small storage
 * API they need. The API stands in for the Apso storage API: it keeps the files
 * in memory, checks the application token of each request and records the
 * request. The expected result of each case comes from the policies in .apsorc.
 */

/* eslint-disable no-await-in-loop */

import * as crypto from "crypto";
import * as http from "http";
import { StorageConfig, StorageOperation, StoragePolicy } from "../storage";
import type { McpClient } from "./cases";
import { Checker } from "./report";
import { Caller } from "./tokens";

type Headers = Record<string, string>;
type Claims = Record<string, unknown>;

const WORKSPACE = "1";
const SERVICE = "1";
const ENVIRONMENT = "development";
const TENANT = "default";
const ROOT = `/workspaces/${WORKSPACE}/services/${SERVICE}/environments/${ENVIRONMENT}/tenants/${TENANT}/storage/buckets/`;
const CONTENT = Buffer.from("apso test access");

interface StoredFile {
  id: string;
  versionId: string;
  bucket: string;
  name: string;
  bytes: Buffer;
}

export interface StorageApi {
  /** Environment that points the service at this API. */
  env: Record<string, string>;
  /** Every request received, as "GET /path?query". */
  requests: string[];
  /** Put a file in a bucket without a request. */
  put(bucket: string, name: string): StoredFile;
  has(file: StoredFile): boolean;
  /** The path of an object, as a request for its metadata names it. */
  objectPath(file: StoredFile): string;
  clear(): void;
  close(): void;
}

const decode = (part: string): Claims => JSON.parse(Buffer.from(part, "base64url").toString());

/** True when the header has an application token that the service signed for the tenant. */
function validApplication(authorization: string | undefined, publicKey: crypto.KeyObject): boolean {
  const [head, body, signature] = (/^ApsoApplication (\S+)$/.exec(authorization ?? "")?.[1] ?? "").split(".");
  if (!signature) return false;
  try {
    const claims = decode(body);
    return (
      crypto.verify("sha256", Buffer.from(`${head}.${body}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")) &&
      decode(head).alg === "ES256" &&
      claims.iss === `apso:service:${SERVICE}:${ENVIRONMENT}` &&
      claims.aud === "apso-storage" &&
      claims.serviceId === SERVICE &&
      claims.environmentId === ENVIRONMENT &&
      claims.tenantId === TENANT &&
      typeof claims.sub === "string" &&
      claims.sub !== "" &&
      Number(claims.exp) * 1000 > Date.now()
    );
  } catch {
    return false;
  }
}

/**
 * Start the local storage API on a free port of 127.0.0.1.
 * @param {string[]} buckets - The declared bucket names
 * @returns {Promise<StorageApi>} The running API
 */
export async function startStorageApi(buckets: string[]): Promise<StorageApi> {
  const bucketIds = Object.fromEntries(buckets.map((name) => [name, crypto.randomUUID()]));
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const requests: string[] = [];
  let files: StoredFile[] = [];

  const add = (bucket: string, name: string, bytes: Buffer): StoredFile => {
    const file = { id: crypto.randomUUID(), versionId: crypto.randomUUID(), bucket, name, bytes };
    files.push(file);
    return file;
  };
  const objectOf = ({ id, name, versionId, bytes }: StoredFile) => ({ id, name, versionId, size: bytes.length, mimeType: "application/octet-stream" });

  /** The JSON or the bytes of a success, or undefined for a 404. */
  const answer = (method: string, url: URL, body: Buffer): object | undefined => {
    const [, bucketId, objectId, versionId] =
      /^([^/]+)\/objects(?:\/([^/]+)(?:\/versions\/([^/]+)\/download)?)?$/.exec(url.pathname.startsWith(ROOT) ? url.pathname.slice(ROOT.length) : "") ?? [];
    const bucket = buckets.find((name) => bucketIds[name] === bucketId);
    if (!bucket) return undefined;
    if (!objectId) {
      if (method === "POST") return { object: objectOf(add(bucket, url.searchParams.get("name") ?? "", body)) };
      const found = files.filter((f) => f.bucket === bucket && f.name.includes(url.searchParams.get("filter") ?? ""));
      return { objects: found.map((file) => objectOf(file)), count: found.length, hasMore: false, nextCursor: null };
    }
    const file = files.find((f) => f.bucket === bucket && f.id === objectId);
    if (!file) return undefined;
    if (method === "DELETE" && url.searchParams.get("version") === file.versionId) {
      files = files.filter((f) => f !== file);
      return { success: true };
    }
    if (method !== "GET") return undefined;
    if (!versionId) return { object: objectOf(file) };
    return versionId === file.versionId ? file.bytes : undefined;
  };

  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const authorized = validApplication(req.headers.authorization, publicKey);
      const result = authorized ? answer(req.method ?? "", new URL(req.url ?? "/", "http://storage"), Buffer.concat(chunks)) : undefined;
      const bytes = Buffer.isBuffer(result) ? result : Buffer.from(JSON.stringify(result ?? {}));
      res.writeHead(result ? 200 : authorized ? 404 : 401, {
        "content-type": Buffer.isBuffer(result) ? "application/octet-stream" : "application/json",
        "content-length": bytes.length,
      });
      res.end(bytes);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as { port: number };

  return {
    env: {
      APSO_STORAGE_CONFIG: JSON.stringify({ apiUrl: `http://127.0.0.1:${port}`, workspaceId: WORKSPACE, serviceId: SERVICE, environment: ENVIRONMENT, buckets: bucketIds }),
      APSO_STORAGE_SIGNING_KEY: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    },
    requests,
    put: (bucket, name) => add(bucket, name, CONTENT),
    has: (file) => files.includes(file),
    objectPath: (file) => `${ROOT}${bucketIds[file.bucket]}/objects/${file.id}`,
    clear: () => {
      files = [];
    },
    close: () => {
      server.close();
    },
  };
}

// ---------- cases ----------

const TOOLS: Record<StorageOperation, string> = {
  upload: "upload_file",
  list: "list_files",
  download: "download_file",
  remove: "delete_file",
};
const OPERATIONS = Object.keys(TOOLS) as StorageOperation[];
/** A folder that no policy permits to the test user. */
const OTHER_FOLDER = "apso-access-other-user";

/** A claim as the service reads it: the exact name first, then the dotted path. */
function readClaim(claims: Claims, path: string): unknown {
  if (path in claims) return claims[path];
  let value: unknown = claims;
  for (const part of path.split(".")) value = value !== null && typeof value === "object" ? (value as Claims)[part] : undefined;
  return value;
}

/** The folder a claim value permits (R38), or undefined for none. */
const folderOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" && value !== "." && value !== ".." && !/[/\\]/.test(value) ? value : undefined;

const folderClaims = (policies: StoragePolicy[]): string[] => [
  ...new Set(policies.flatMap(({ condition }) => (condition.type === "folder" ? [condition.claim] : []))),
];

const foldersFor = (policies: StoragePolicy[], claims: Claims): string[] => [
  ...new Set(folderClaims(policies).flatMap((claim) => folderOf(readClaim(claims, claim)) ?? [])),
];

export interface StorageCaseContext {
  api: StorageApi;
  storage: StorageConfig;
  t: Checker;
  /** Headers for a signed-in user. */
  user: (caller?: Caller) => Headers;
  /** The claim that holds the user ID. A token without it is not valid. */
  userIdClaim: string;
  mcp: (headers: Headers) => Promise<McpClient>;
}

/** The claims in the token of these headers. */
const claimsOf = (headers: Headers): Claims => decode(headers.authorization.split(".")[1]);

/**
 * The claims to add to the default test token, so that each folder claim holds
 * a folder. A claim the token already has keeps its value: iss or exp with a
 * different value makes the token not valid.
 */
function addedClaims(claims: string[], usual: Claims): Record<string, string> {
  const added = claims.filter((claim) => {
    const root = claim in usual ? claim : claim.split(".")[0];
    const taken = usual[root];
    return readClaim(usual, claim) === undefined && (taken === undefined || (typeof taken === "object" && !Array.isArray(taken)));
  });
  return Object.fromEntries(added.map((claim, index) => [claim, `apso-access-folder-${index + 1}`]));
}

/**
 * Call each file tool on each declared bucket, and compare the result with the
 * policies of the bucket. The service must be running with the env of ctx.api.
 * @param {StorageCaseContext} ctx - The service, the local API and the buckets
 * @returns {Promise<void>} Resolves when the cases have run; results are on ctx.t
 */
export async function runStorageCases(ctx: StorageCaseContext): Promise<void> {
  const { api, storage, t } = ctx;
  const allClaims = folderClaims(storage.buckets.flatMap(({ policies = [] }) => policies));
  const usual = claimsOf(ctx.user());
  const claims = addedClaims(allClaims, usual);
  const member = ctx.user({ claims });
  // null takes the value out of a claim that the default token has, such as the email.
  const absent = ctx.user({
    claims: Object.fromEntries(allClaims.filter((claim) => claim !== ctx.userIdClaim && folderOf(readClaim(usual, claim)) !== undefined).map((claim) => [claim, null])),
  });

  /** One tool call as this user, with the requests that the local API received for it. */
  const use = async (operation: StorageOperation, bucket: string, file: { name: string; id?: string; versionId?: string }, headers: Headers) => {
    const args = {
      upload: { bucket, name: file.name, mimeType: "application/octet-stream", contentBase64: CONTENT.toString("base64"), attemptId: crypto.randomUUID() },
      list: { bucket },
      download: { bucket, objectId: file.id, versionId: file.versionId },
      remove: { bucket, objectId: file.id, versionId: file.versionId },
    }[operation];
    const before = api.requests.length;
    let result: { json?: any; error?: string };
    try {
      const client = await ctx.mcp(headers);
      result = await client.callTool(TOOLS[operation], args);
    } catch (error) {
      result = { error: String(error) };
    }
    return { ...result, requests: api.requests.slice(before) };
  };
  type Result = Awaited<ReturnType<typeof use>>;
  const shown = ({ json, error, requests }: Result) => `${error ?? JSON.stringify(json)?.slice(0, 200)}; requests: ${requests.join(", ") || "none"}`;
  const namesOf = (result: Result): string[] => (Array.isArray(result.json?.objects) ? result.json.objects.map((object: any) => object.name) : []);

  for (const { name: bucket, policies = [] } of storage.buckets) {
    for (const operation of OPERATIONS) {
      const named = policies.filter((policy) => policy.operations.includes(operation));
      const where = `${TOOLS[operation]} in bucket "${bucket}"`;

      /** The call is refused. A folder policy can send one lookup of the file. */
      const refused = async (label: string, headers: Headers, folder: string, lookup = false) => {
        api.clear();
        const file = api.put(bucket, `${folder}/a.bin`);
        const result = await use(operation, bucket, operation === "upload" ? { name: `${folder}/new.bin` } : file, headers);
        const permitted = lookup ? [`GET ${api.objectPath(file)}`] : [];
        t.assert(
          label,
          Boolean(result.error?.includes(`do not permit ${operation} for this user`)) && result.requests.every((request, index) => request === permitted[index]) && api.has(file),
          shown(result)
        );
      };
      /** The call succeeds for a file in this folder. */
      const permitted = async (label: string, folder: string) => {
        api.clear();
        const file = api.put(bucket, `${folder}/a.bin`);
        const result = await use(operation, bucket, operation === "upload" ? { name: `${folder}/new.bin` } : file, member);
        const done = {
          upload: () => result.json?.object?.name === `${folder}/new.bin`,
          list: () => namesOf(result).includes(file.name),
          download: () => result.json?.contentBase64 === CONTENT.toString("base64"),
          remove: () => !api.has(file),
        }[operation];
        t.assert(label, result.error === undefined && done(), shown(result));
      };

      if (named.length === 0) {
        await refused(`[R36] ${where} is refused, because no policy names ${operation}`, member, OTHER_FOLDER);
        continue;
      }
      if (named.some(({ condition }) => condition.type === "signed-in")) {
        await permitted(`[R37] ${where} is permitted for a signed-in user`, OTHER_FOLDER);
        continue;
      }

      const folders = foldersFor(named, claimsOf(member));
      for (const folder of folders) await permitted(`[R38] ${where} is permitted in the folder "${folder}" of the user`, folder);
      if (folders.length === 0) {
        await refused(`[R38] ${where} is refused, because no claim of the user holds a folder`, member, OTHER_FOLDER);
      } else if (operation === "list") {
        api.clear();
        api.put(bucket, `${OTHER_FOLDER}/a.bin`);
        // The platform finds the filter at any position in a name.
        for (const folder of folders) api.put(bucket, `${OTHER_FOLDER}/${folder}/a.bin`);
        const own = folders.map((folder) => api.put(bucket, `${folder}/a.bin`).name);
        const result = await use(operation, bucket, { name: "" }, member);
        t.assert(`[R38] ${where} gives no file of another folder`, result.error === undefined && JSON.stringify(namesOf(result).sort()) === JSON.stringify(own.sort()), shown(result));
      } else {
        await refused(`[R38] ${where} is refused in a folder that is not of the user`, member, OTHER_FOLDER, operation !== "upload");
      }
      if (folders.length > 0 && foldersFor(named, claimsOf(absent)).length === 0)
        await refused(`[R38] ${where} is refused for a user without the claim`, absent, folders[0]);
    }
  }
  api.clear();
}
