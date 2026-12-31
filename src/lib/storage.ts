const STORAGE_OPERATIONS = ["upload", "list", "download", "remove"] as const;

export type StorageOperation = (typeof STORAGE_OPERATIONS)[number];

/** There is no file owner condition, because the platform records no uploader. */
export type StoragePolicyCondition = { type: "signed-in" } | { type: "folder"; claim: string };

export interface StoragePolicy {
  operations: StorageOperation[];
  condition: StoragePolicyCondition;
}

export interface StorageConfig {
  buckets: { name: string; public?: boolean; versioning?: boolean; policies?: StoragePolicy[] }[];
}

function fail(field: string, reason: string): never {
  throw Object.assign(new Error(`.apsorc ${field} ${reason}`), { userError: true });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkCondition(condition: unknown, field: string): void {
  if (!isObject(condition)) fail(field, "must be an object.");
  const { type, claim } = condition;
  if (type !== "signed-in" && type !== "folder") fail(`${field}.type`, "must be signed-in or folder.");
  const permitted = type === "folder" ? ["type", "claim"] : ["type"];
  if (Object.keys(condition).some((key) => !permitted.includes(key))) fail(field, "has an unknown field.");
  if (type === "folder" && (typeof claim !== "string" || !claim.trim()))
    fail(`${field}.claim`, "must be a string with a non-whitespace character.");
}

function checkPolicies(policies: unknown, field: string): void {
  if (!Array.isArray(policies)) fail(field, "must be an array.");
  for (const [index, policy] of (policies as unknown[]).entries()) {
    const policyField = `${field}[${index}]`;
    if (!isObject(policy)) fail(policyField, "must be an object.");
    if (Object.keys(policy).some((key) => !["operations", "condition"].includes(key)))
      fail(policyField, "has an unknown field.");
    const { operations, condition } = policy;
    if (!Array.isArray(operations) || operations.length === 0)
      fail(`${policyField}.operations`, "must be an array with one or more operations.");
    for (const [position, operation] of (operations as unknown[]).entries()) {
      if (!STORAGE_OPERATIONS.includes(operation as StorageOperation))
        fail(`${policyField}.operations[${position}]`, `must be one of ${STORAGE_OPERATIONS.join(", ")}.`);
    }
    checkCondition(condition, `${policyField}.condition`);
  }
}

/**
 * Validate storage metadata without disclosure of supplied values or unknown keys.
 * @param raw - The storage declaration.
 * @returns The declaration, or undefined when absent.
 */
export function parseStorage(raw: unknown): StorageConfig | undefined {
  if (raw === undefined) return undefined;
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
    if (Object.keys(bucket).some((key) => !["name", "public", "versioning", "policies"].includes(key)))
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
    if (bucket.policies !== undefined) checkPolicies(bucket.policies, `${field}.policies`);
  }
  return raw as StorageConfig;
}
