import crypto from "node:crypto";

export const CLERK_MOCK_ORIGIN_ENV = "AUTH_SMOKE_CLERK_MOCK_URL";
export const CLERK_API_ORIGIN = "https://api.clerk.com";
export const DEFAULT_CLERK_SECRET = "sk_test_smoke";

const VALID_MODES = new Set(["admin", "member", "unavailable"]);
const MEMBERSHIP_PATH_RE = /^\/v1\/organizations\/([^/]+)\/memberships$/;

const b64url = (value) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

function assertValidMode(mode) {
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid Clerk mock mode: ${String(mode)}. Expected "admin", "member", or "unavailable".`);
  }
}

export function mintClerkOAuthToken(payload, { key, alg = "RS256", kid = "k1" } = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypeError("Clerk OAuth token payload must be a plain object.");
  }
  if (Object.prototype.hasOwnProperty.call(payload, "o") && payload.o !== undefined) {
    throw new Error('Roleless Clerk OAuth tokens must not define an "o" claim.');
  }

  const now = Math.floor(Date.now() / 1000);
  const body = { iat: now, exp: now + 600, ...payload };
  for (const field of Object.keys(body)) {
    if (body[field] === undefined) delete body[field];
  }

  const head = `${b64url({ alg, typ: "at+jwt", kid })}.${b64url(body)}`;
  let sig = "";
  if (alg === "none") {
    sig = "";
  } else if (!key) {
    throw new Error(`Signing key is required for alg "${alg}".`);
  } else if (alg === "RS256") {
    sig = crypto.sign("sha256", Buffer.from(head), key).toString("base64url");
  } else if (alg === "HS256") {
    sig = crypto.createHmac("sha256", key).update(head).digest("base64url");
  } else if (alg === "EdDSA") {
    sig = crypto.sign(null, Buffer.from(head), key).toString("base64url");
  } else if (alg === "ES256") {
    sig = crypto.sign("sha256", Buffer.from(head), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
  } else {
    throw new Error(`Unsupported JWT signing algorithm: ${String(alg)}`);
  }

  return `${head}.${sig}`;
}

export function createClerkMembershipHandler({ secretKey = DEFAULT_CLERK_SECRET, mode = "admin" } = {}) {
  assertValidMode(mode);
  let currentMode = mode;
  const calls = [];

  const handleRequest = ({ method, url, authorization } = {}) => {
    let parsed;
    try {
      parsed = new URL(String(url ?? ""), CLERK_API_ORIGIN);
    } catch {
      parsed = null;
    }

    const match = parsed ? MEMBERSHIP_PATH_RE.exec(parsed.pathname) : null;
    let organizationId = null;
    let validOrgId = false;
    if (match) {
      try {
        organizationId = decodeURIComponent(match[1]);
        validOrgId = organizationId.length > 0;
      } catch {
        organizationId = null;
      }
    }

    const rawUserId = parsed ? parsed.searchParams.get("user_id") : null;
    const userId = rawUserId !== null && rawUserId.length > 0 ? rawUserId : null;
    const normalizedAuth = authorization ?? null;

    let status;
    let body;
    if (method !== "GET" || !validOrgId || !userId) {
      status = 404;
      body = { errors: [{ message: "Not found" }] };
    } else if (normalizedAuth !== `Bearer ${secretKey}`) {
      status = 401;
      body = { errors: [{ message: "Unauthorized" }] };
    } else if (currentMode === "unavailable") {
      status = 503;
      body = { errors: [{ message: "Clerk membership API unavailable" }] };
    } else {
      status = 200;
      body = {
        data: [
          {
            organization: { id: organizationId },
            public_user_data: { user_id: userId },
            role: currentMode === "admin" ? "org:admin" : "org:member",
          },
        ],
      };
    }

    calls.push({
      method,
      url,
      organizationId,
      userId,
      authorization: normalizedAuth,
      status,
    });

    return { status, body };
  };

  return {
    handleRequest,
    setMode(nextMode) {
      assertValidMode(nextMode);
      currentMode = nextMode;
    },
    getCalls() {
      return calls.map((entry) => ({ ...entry }));
    },
    resetCalls() {
      calls.length = 0;
    },
  };
}
