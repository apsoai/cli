/**
 * Storage API
 *
 * Unlike the other services, these requests go directly to the platform server:
 * the storage route of the web app (the configured apiUrl) accepts no tenant.
 */

import { api, ApiClientError } from "./client";
import { globalConfig } from "../config";
import type { ServiceEnv } from "./services";

/** The service environment and tenant whose buckets a request acts on. */
export interface StorageTarget {
  workspaceId: string;
  serviceId: string;
  environment: ServiceEnv;
  tenant: string;
}

export interface StorageBucket {
  id: string;
  name: string;
  isPublic: boolean;
  archivedAt: string | null;
}

export interface StorageObject {
  id: string;
  name: string;
  versionId: string;
  /** The byte count, or null when the server does not know it. */
  size: number | null;
}

/** One row of a bucket's file list. A null value is unknown to the server. */
export interface StorageFile {
  name: string;
  size: number | null;
  mimeType: string | null;
  modifiedAt: string | null;
  versionId: string | null;
}

/** The bytes to upload, with the name and the type that the server stores. */
export interface UploadFile {
  name: string;
  contentType: string;
  bytes: Buffer;
}

/** The platform server behind each web app origin. */
const PLATFORM_SERVERS: Record<string, string> = {
  "https://app.apso.cloud": "https://api.apso.dev",
  "https://app.staging.apso.cloud": "https://api.staging.apso.dev",
};

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * The platform server for the configured apiUrl. An apiUrl with no known server
 * is an error, so the login token never goes to a server it was not issued for.
 * @returns the server's URL
 */
function platformServerUrl(): string {
  const override = process.env.APSO_SERVER_URL?.trim();
  if (override) {
    const url = parseUrl(override);
    if (
      !url ||
      (url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) ||
      url.username || url.password || url.pathname !== "/" ||
      override.includes("?") || override.includes("#")
    ) {
      throw new Error("APSO_SERVER_URL must be an HTTPS origin, or an HTTP origin on localhost, 127.0.0.1 or [::1], without credentials, a path, a query or a fragment.");
    }
    return url.origin;
  }
  const { apiUrl } = globalConfig.read();
  const server = PLATFORM_SERVERS[parseUrl(apiUrl)?.origin ?? ""];
  if (!server) {
    throw new Error(
      `No platform server is known for the API URL ${apiUrl}. Set APSO_SERVER_URL to the platform server URL.`
    );
  }
  return server;
}

function bucketsPath(target: StorageTarget): string {
  const segment = encodeURIComponent;
  return (
    `/workspaces/${segment(target.workspaceId)}/services/${segment(target.serviceId)}` +
    `/environments/${segment(target.environment)}/tenants/${segment(target.tenant)}/storage/buckets`
  );
}

// The explicit workspace header stops an APSO_WORKSPACE_ID value from naming a
// different workspace than the path does.
const requestOptions = (target: StorageTarget) => ({
  baseUrl: platformServerUrl(),
  headers: { "X-Workspace-Id": target.workspaceId },
});

const unexpected = () => new Error("The platform server sent an unexpected storage response.");

function adaptBucket(raw: Record<string, any> | null | undefined): StorageBucket {
  if (
    typeof raw?.id !== "string" ||
    typeof raw.name !== "string" ||
    typeof raw.isPublic !== "boolean" ||
    (raw.archived_at !== undefined && raw.archived_at !== null && typeof raw.archived_at !== "string")
  ) {
    throw unexpected();
  }
  return {
    id: raw.id,
    name: raw.name,
    isPublic: raw.isPublic,
    archivedAt: raw.archived_at ?? null,
  };
}

export const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

// encodeURIComponent keeps "..", which would select a different route.
function uuidSegment(id: unknown): string {
  if (typeof id !== "string" || !UUID.test(id)) throw unexpected();
  return encodeURIComponent(id);
}

const isSize = (size: unknown): boolean => size === null || (Number.isSafeInteger(size) && Number(size) >= 0);

function adaptObject(raw: Record<string, any>): StorageObject {
  const size = raw.size ?? null;
  if (!isSize(size)) throw unexpected();
  uuidSegment(raw.id);
  uuidSegment(raw.versionId);
  return { id: raw.id, name: raw.name, versionId: raw.versionId, size };
}

function adaptFile(raw: Record<string, any> | null | undefined): StorageFile {
  if (
    typeof raw?.name !== "string" ||
    !isSize(raw.size) ||
    [raw.mimeType, raw.modifiedAt, raw.versionId].some((value) => value !== null && typeof value !== "string")
  ) {
    throw unexpected();
  }
  const { name, size, mimeType, modifiedAt, versionId } = raw;
  return { name, size, mimeType, modifiedAt, versionId };
}

const objectsPath = (target: StorageTarget, bucketId: string) =>
  `${bucketsPath(target)}/${uuidSegment(bucketId)}/objects`;

// Requests the next page only when the caller asks for it.
async function* objectPages(
  target: StorageTarget,
  bucketId: string,
  filter?: string
): AsyncGenerator<Record<string, any>[]> {
  const path = objectsPath(target, bucketId);
  const used = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    // Each page needs the cursor of the page before it.
    // eslint-disable-next-line no-await-in-loop
    const raw = await api.get<{ objects?: Record<string, any>[]; hasMore?: boolean; nextCursor?: unknown }>(path, {
      ...requestOptions(target),
      params: { filter, limit: 1000, cursor },
    });
    if (!Array.isArray(raw?.objects)) throw unexpected();
    yield raw.objects;
    if (!raw.hasMore) return;
    const next = raw.nextCursor;
    if (typeof next !== "string" || !next || used.has(next)) throw unexpected();
    used.add(next);
    cursor = next;
  }
}

// The default of 30 seconds stops a slow upload.
const UPLOAD_TIMEOUT_MS = 5 * 60_000;

const LINK_PATH = "/storage/links/";

export const storageApi = {
  // The server returns the stored bucket when the name already exists, so the
  // result can be a bucket with public access.
  async createBucket(target: StorageTarget, name: string): Promise<StorageBucket> {
    const raw = await api.post<{ bucket?: Record<string, any> }>(
      bucketsPath(target),
      { name, isPublic: false },
      requestOptions(target)
    );
    return adaptBucket(raw?.bucket);
  },

  async listBuckets(target: StorageTarget): Promise<StorageBucket[]> {
    const raw = await api.get<{ buckets?: Record<string, any>[] }>(
      bucketsPath(target),
      requestOptions(target)
    );
    if (!Array.isArray(raw?.buckets)) throw unexpected();
    return raw.buckets.map((bucket) => adaptBucket(bucket));
  },

  // The server's filter matches a part of the name, so read each page until the
  // name is equal.
  async findObject(target: StorageTarget, bucketId: string, name: string): Promise<StorageObject | null> {
    for await (const objects of objectPages(target, bucketId, name)) {
      const found = objects.find((object) => object?.name === name);
      if (found) return adaptObject(found);
    }
    return null;
  },

  async listObjects(target: StorageTarget, bucketId: string): Promise<StorageFile[]> {
    const files: StorageFile[] = [];
    for await (const objects of objectPages(target, bucketId)) {
      files.push(...objects.map((object) => adaptFile(object)));
    }
    return files;
  },

  // The server returns the same version for each request with the same attemptId.
  async uploadObject(
    target: StorageTarget,
    bucketId: string,
    file: UploadFile,
    attemptId: string
  ): Promise<StorageObject> {
    const options = requestOptions(target);
    const raw = await api.post<{ object?: Record<string, any> }>(objectsPath(target, bucketId), file.bytes, {
      ...options,
      params: { name: file.name },
      timeout: UPLOAD_TIMEOUT_MS,
      headers: {
        ...options.headers,
        "Content-Type": "application/octet-stream",
        "X-File-Content-Type": file.contentType,
        "X-File-Size": String(file.bytes.length),
        "X-Upload-Attempt-Id": attemptId,
      },
    });
    if (!raw?.object) throw unexpected();
    const object = adaptObject(raw.object);
    if (object.name !== file.name || object.size !== file.bytes.length) throw unexpected();
    return object;
  },

  // The link is a secret: no error from this method contains it.
  async createLink(
    target: StorageTarget,
    bucketId: string,
    object: StorageObject,
    expiresIn: number
  ): Promise<string> {
    const options = requestOptions(target);
    let raw: { url?: unknown; expiresIn?: unknown } | null;
    try {
      raw = await api.post(
        `${bucketsPath(target)}/${uuidSegment(bucketId)}/objects/${uuidSegment(object.id)}/links`,
        { version: object.versionId, expiresIn },
        options
      );
    } catch (error) {
      // Status 0 has the text of a network or JSON parse error, which can quote the link.
      if (error instanceof ApiClientError && error.statusCode === 0) {
        throw new ApiClientError("The platform server did not complete the request for a file link.", 0);
      }
      throw error;
    }
    const url = typeof raw?.url === "string" ? parseUrl(raw.url) : null;
    if (
      !url ||
      url.origin !== options.baseUrl ||
      !url.pathname.startsWith(LINK_PATH) ||
      url.username || url.password ||
      raw?.expiresIn !== expiresIn
    ) {
      throw new Error("The platform server sent an incorrect file link.");
    }
    return url.href;
  },

  // A direct fetch: apiRequest would add the login token and parse the bytes. The
  // caller must not show an error from this method, because its text can contain the link.
  openLink(url: string, signal: AbortSignal): Promise<Response> {
    return fetch(url, {
      headers: { "Accept-Encoding": "identity" },
      redirect: "manual",
      signal,
    });
  },

  // Removes all versions of one file. An empty response has no "success", so the
  // status alone does not confirm the removal.
  async removeObject(target: StorageTarget, bucketId: string, objectId: string): Promise<void> {
    const raw = await api.delete<{ success?: unknown }>(
      `${bucketsPath(target)}/${uuidSegment(bucketId)}/objects/${uuidSegment(objectId)}`,
      { ...requestOptions(target), params: { version: "all" } }
    );
    if (raw?.success !== true) throw unexpected();
  },

  // Public access has its own approval route. The server refuses a PATCH with isPublic true.
  async setBucketAccess(target: StorageTarget, bucketId: string, isPublic: boolean): Promise<StorageBucket> {
    const path = `${bucketsPath(target)}/${encodeURIComponent(bucketId)}`;
    const options = requestOptions(target);
    const raw = isPublic
      ? await api.post<{ bucket?: Record<string, any> }>(`${path}/public-read-approval`, {}, options)
      : await api.patch<{ bucket?: Record<string, any> }>(path, { isPublic: false }, options);
    const bucket = adaptBucket(raw?.bucket);
    if (bucket.id !== bucketId || bucket.isPublic !== isPublic) throw unexpected();
    return bucket;
  },
};
