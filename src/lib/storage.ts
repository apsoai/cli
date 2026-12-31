export interface StorageConfig {
  buckets: { name: string; public?: boolean; versioning?: boolean }[];
}

/**
 * Validate storage metadata without disclosure of supplied values or unknown keys.
 * @param raw - The storage declaration.
 * @returns The declaration, or undefined when absent.
 */
export function parseStorage(raw: unknown): StorageConfig | undefined {
  if (raw === undefined) return undefined;
  const fail = (field: string, reason: string): never => {
    throw Object.assign(new Error(`.apsorc ${field} ${reason}`), { userError: true });
  };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    fail("storage", "must be an object.");
  const storage = raw as Record<string, unknown>;
  if (Object.keys(storage).some((key) => key !== "buckets"))
    fail("storage", "has an unknown field.");
  if (!Array.isArray(storage.buckets)) fail("storage.buckets", "must be an array.");
  const names = new Set<string>();
  for (const [index, rawBucket] of (storage.buckets as unknown[]).entries()) {
    const field = `storage.buckets[${index}]`;
    if (rawBucket === null || typeof rawBucket !== "object" || Array.isArray(rawBucket))
      fail(field, "must be an object.");
    const bucket = rawBucket as Record<string, unknown>;
    if (Object.keys(bucket).some((key) => !["name", "public", "versioning"].includes(key)))
      fail(field, "has an unknown field.");
    if (typeof bucket.name !== "string" || !bucket.name.trim() || [...bucket.name].length > 80)
      fail(`${field}.name`, "must contain 1 to 80 Unicode code points and a non-whitespace character.");
    const name = bucket.name as string;
    if (names.has(name)) fail(`${field}.name`, "must be unique.");
    names.add(name);
    for (const flag of ["public", "versioning"]) {
      if (flag in bucket && typeof bucket[flag] !== "boolean")
        fail(`${field}.${flag}`, "must be true or false.");
    }
  }
  return raw as StorageConfig;
}
