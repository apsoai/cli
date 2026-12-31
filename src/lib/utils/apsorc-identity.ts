import { parseStorage } from "../storage";
import * as fs from "fs";
import * as path from "path";

export interface ApsorcIdentity {
  /** Service slug. Becomes service.name in telemetry. */
  serviceName: string;
  serviceId: string;
  workspaceId: string;
}

/**
 * Write the registered service's name and ids into .apsorc so the generated
 * service can report who it is at startup. Returns false, and leaves the file
 * unchanged, when there is no .apsorc or it is not plain JSON (a JSONC file
 * with comments, for example). Also returns false if writing fails. A failed
 * write may modify the file. The caller decides whether that matters.
 *
 * @param {string} projectDir - The folder that holds .apsorc.
 * @param {ApsorcIdentity} identity - The registered service's name and ids.
 * @returns {boolean} True when the file was written.
 */
export function writeApsorcIdentity(
  projectDir: string,
  identity: ApsorcIdentity
): boolean {
  const file = path.join(projectDir, ".apsorc");
  if (!fs.existsSync(file)) return false;
  const raw = fs.readFileSync(file, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
    parseStorage((parsed as { storage?: unknown } | null)?.storage);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }
  const indent = /\n([\t ]+)"/.exec(raw)?.[1] ?? "  ";
  const rest: Record<string, unknown> = {
    ...(parsed as Record<string, unknown>),
  };
  delete rest.serviceName;
  delete rest.serviceId;
  delete rest.workspaceId;
  const ids = identityKeys(identity);
  // Keep "version" first, then the identity, then the rest of the file.
  const next =
    "version" in rest
      ? { version: rest.version, ...ids, ...rest }
      : { ...ids, ...rest };
  try {
    fs.writeFileSync(file, JSON.stringify(next, null, indent) + "\n");
    return true;
  } catch {
    return false;
  }
}

/**
 * The three identity keys as .apsorc stores them: every value is a string.
 *
 * @param {ApsorcIdentity} identity - The registered service's name and ids.
 * @returns {ApsorcIdentity} The keys in .apsorc order.
 */
function identityKeys(identity: ApsorcIdentity): ApsorcIdentity {
  return {
    serviceName: String(identity.serviceName),
    serviceId: String(identity.serviceId),
    workspaceId: String(identity.workspaceId),
  };
}

/**
 * The warning a command prints when writeApsorcIdentity returns false. It
 * gives the keys and values, so the user can add them to .apsorc by hand.
 *
 * @param {ApsorcIdentity} identity - The registered service's name and ids.
 * @returns {string} The warning text.
 */
export function apsorcIdentityWarning(identity: ApsorcIdentity): string {
  const keys = JSON.stringify(identityKeys(identity), null, 2)
    .split("\n")
    .slice(1, -1)
    .join("\n");
  return (
    "Could not write the service identity into .apsorc (the file is missing, is not plain JSON, or could not be written). " +
    "The service is registered and linked. Check file write access and available disk space, then check that .apsorc is complete and restore any damaged contents before adding these keys to .apsorc by hand.\n" +
    keys
  );
}
