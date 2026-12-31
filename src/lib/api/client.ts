/**
 * Platform API Client
 *
 * HTTP client for making authenticated requests to the Apso platform.
 * Features:
 * - Automatic token refresh
 * - Request/response interceptors
 * - Retry with exponential backoff. Timeouts, network errors and 5xx responses
 *   are retried only for GET, PUT and DELETE; a POST or PATCH is sent once so the
 *   server never runs a write twice. 429 and the 401 token refresh are retried for every method.
 * - Timeout handling
 */

import {
  ApiError,
  ApiRequestOptions,
  TokenRefreshResponse,
} from "./types";
import { globalConfig, credentials, projectLink } from "../config";

/**
 * Default request timeout in milliseconds
 */
const DEFAULT_TIMEOUT = 30_000;

/**
 * Maximum retry attempts for failed requests
 */
const MAX_RETRIES = 3;

/**
 * Base delay for exponential backoff in milliseconds
 */
const BACKOFF_BASE_DELAY = 1000;

/**
 * Idempotent methods that may be resent after a timeout or a 5xx response.
 * POST and PATCH are left out: the server may have applied the write even
 * though the response was lost (#125).
 */
const RETRYABLE_METHODS = new Set(["GET", "PUT", "DELETE"]);

/**
 * True for an aborted fetch. Checks the name rather than `instanceof Error`,
 * because the DOMException fetch throws can come from another realm.
 * @param error - the value a failed fetch rejected with
 * @returns whether the request was aborted
 */
function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

/**
 * Refusals the user resolves in the web app, and where: "service" is the
 * service's Deployments page (size and staging), "billing" the workspace's
 * Billing page.
 */
export const APP_FIX_PAGES: Record<string, "service" | "billing"> = {
  STAGING_REQUIRES_PAID_SERVICE: "service",
  STAGING_ADDON_REQUIRED: "service",
  STAGING_ADDON_PURCHASE_FAILED: "service",
  SERVICE_SUSPENDED: "billing",
};

/**
 * Custom error class for API errors
 */
export class ApiClientError extends Error {
  /** Machine code from the server (e.g. SERVICE_LIMIT_REACHED), when present. */
  public code?: string;
  /** Relative URL to send the user to resolve the error (e.g. an upgrade page). */
  public upgradeUrl?: string;

  constructor(
    message: string,
    public statusCode: number,
    public details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "ApiClientError";
  }

  /**
   * Check if error is due to authentication failure
   */
  isAuthError(): boolean {
    return this.statusCode === 401;
  }

  /**
   * Check if error is an entitlement/plan limit that the user can resolve by
   * upgrading (e.g. the free-tier service or deploy limit).
   */
  isLimitError(): boolean {
    if (this.code && this.code in APP_FIX_PAGES) return true;
    return (
      (this.statusCode === 403 || this.statusCode === 402) &&
      (this.code === "SERVICE_LIMIT_REACHED" ||
        this.code === "LIMIT_REACHED" ||
        Boolean(this.upgradeUrl))
    );
  }

  /**
   * Check if error is a rate limit error
   */
  isRateLimitError(): boolean {
    return this.statusCode === 429;
  }

  /**
   * Check if error is a server error (5xx)
   */
  isServerError(): boolean {
    return this.statusCode >= 500 && this.statusCode < 600;
  }
}

/**
 * Check if we're running in an environment with network access
 */
export async function checkNetworkConnectivity(): Promise<boolean> {
  try {
    const config = globalConfig.read();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    const response = await fetch(`${config.apiUrl}/health`, {
      method: "HEAD",
      signal: controller.signal,
    });

    clearTimeout(timeoutId);
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Sleep for a given number of milliseconds
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Pick the error sentence from an error body: `message` when it is a non-empty
 * string, else the BFF's `error` when it is a non-empty string, else the fallback.
 * A non-string value (an object, an array) is never converted: converting one can
 * throw, and the catch block in apiRequest would then send the write again (#320).
 * @param errorData - The parsed error body.
 * @param fallback - The sentence to use when the body has no string message.
 * @returns The error sentence.
 */
function pickMessage(errorData: unknown, fallback: string): string {
  const obj = (errorData ?? {}) as Record<string, unknown>;
  if (typeof obj.message === "string" && obj.message) return obj.message;
  if (typeof obj.error === "string" && obj.error) return obj.error;
  return fallback;
}

/**
 * Pull an entitlement/limit code + upgrade URL out of an error body. Handles
 * both a flat body ({ code, upgradeUrl, message }) and the BFF's wrapped shape
 * where the backend error is a JSON string in `.error`.
 */
function extractLimitInfo(errorData: unknown): {
  code?: string;
  upgradeUrl?: string;
  message?: string;
} {
  const candidates: Record<string, unknown>[] = [];
  if (errorData && typeof errorData === "object") {
    const obj = errorData as Record<string, unknown>;
    candidates.push(obj);
    if (typeof obj.error === "string") {
      try {
        const parsed = JSON.parse(obj.error);
        if (parsed && typeof parsed === "object") candidates.push(parsed);
      } catch {
        /* not JSON — ignore */
      }
    }
  }
  for (const c of candidates) {
    const code = typeof c.code === "string" ? c.code : undefined;
    const upgradeUrl = typeof c.upgradeUrl === "string" ? c.upgradeUrl : undefined;
    if (code || upgradeUrl) {
      return {
        code,
        upgradeUrl,
        message: typeof c.message === "string" ? c.message : undefined,
      };
    }
  }
  return {};
}

/**
 * Calculate backoff delay with jitter
 */
function getBackoffDelay(attempt: number): number {
  const delay = BACKOFF_BASE_DELAY * 2**attempt;
  const jitter = Math.random() * 0.3 * delay;
  return delay + jitter;
}

/**
 * Build URL with query parameters
 */
function buildUrl(
  baseUrl: string,
  path: string,
  params?: Record<string, string | number | boolean | undefined>
): string {
  const url = new URL(path, baseUrl);

  if (params) {
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined) {
        url.searchParams.append(key, String(value));
      }
    });
  }

  return url.toString();
}

// A Buffer goes out byte for byte. Each other body goes out as JSON.
function encodeBody(body: unknown): string | Buffer | undefined {
  if (Buffer.isBuffer(body)) return body;
  return body ? JSON.stringify(body) : undefined;
}

/**
 * Refresh the access token using the refresh token
 */
async function refreshAccessToken(): Promise<boolean> {
  const creds = credentials.read();
  // APSO_TOKEN has no refresh token and must never be written or cleared.
  if (!creds || creds.source === "env") {
    return false;
  }

  try {
    const config = globalConfig.read();
    const response = await fetch(buildUrl(config.apiUrl, "/api/auth/cli/refresh"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        refreshToken: creds.tokens.refreshToken,
      }),
    });

    if (!response.ok) {
      // The server rejected the refresh token, so the stored session is dead. Clear it, or
      // `apso login` trusts the local expiresAt and refuses to log in again (#178).
      // Network errors land in the catch below and keep the credentials.
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        credentials.clear();
      }
      return false;
    }

    const data = (await response.json()) as TokenRefreshResponse;

    // Update stored credentials with new access token
    credentials.write({
      tokens: {
        ...creds.tokens,
        accessToken: data.accessToken,
        expiresAt: new Date(
          Date.now() + data.expiresIn * 1000
        ).toISOString(),
      },
      user: creds.user,
    });

    return true;
  } catch {
    return false;
  }
}

/**
 * Make an authenticated request to the platform API
 * Note: Sequential retries are intentional for proper backoff behavior
 */
/* eslint-disable no-await-in-loop */
export async function apiRequest<T>(
  path: string,
  options: ApiRequestOptions = {}
): Promise<T> {
  const {
    method = "GET",
    body,
    params,
    headers = {},
    timeout = DEFAULT_TIMEOUT,
    skipAuth = false,
    baseUrl,
  } = options;

  const config = globalConfig.read();
  const url = buildUrl(baseUrl ?? config.apiUrl, path, params);
  const retryOnFailure = RETRYABLE_METHODS.has(method);

  // Build request headers
  const requestHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": `apso-cli/${getCliVersion()}`,
    ...headers,
  };

  // Add authentication if not skipped
  if (!skipAuth) {
    const creds = credentials.read();
    if (!creds) {
      throw new ApiClientError(
        "Not authenticated. Run 'apso login' first.",
        401
      );
    }

    // Check if token needs refresh
    if (credentials.needsRefresh()) {
      const refreshed = await refreshAccessToken();
      if (!refreshed) {
        throw new ApiClientError(
          "Session expired. Please run 'apso login' again.",
          401
        );
      }
    }

    // Re-read credentials after potential refresh
    const freshCreds = credentials.read();
    if (freshCreds) {
      requestHeaders.Authorization = `Bearer ${freshCreds.tokens.accessToken}`;
    }

    // The BFF's workspace-scoped routes read the active workspace from an
    // X-Workspace-Id header for Bearer clients (browsers use a signed cookie).
    // Resolve the active workspace id from, in order: an explicit header the
    // caller passed, the APSO_WORKSPACE_ID env override, or the linked project.
    if (!requestHeaders["X-Workspace-Id"]) {
      const activeWorkspaceId =
        process.env.APSO_WORKSPACE_ID ||
        projectLink.read()?.workspaceId ||
        globalConfig.read().activeWorkspaceId;
      if (activeWorkspaceId) {
        requestHeaders["X-Workspace-Id"] = String(activeWorkspaceId);
      }
    }
  }

  // Make request with retries
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeout);

      let response: Response;
      try {
        response = await fetch(url, {
          method,
          headers: requestHeaders,
          body: encodeBody(body),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeoutId);
      }

      // Handle response
      if (response.ok) {
        // Handle empty responses
        const contentType = response.headers.get("content-type");
        if (
          contentType?.includes("application/json") &&
          response.status !== 204
        ) {
          return (await response.json()) as T;
        }
        return {} as T;
      }

      // Parse error response
      const fallbackError: ApiError = {
        statusCode: response.status,
        message: response.statusText,
      };
      let errorData: ApiError;
      try {
        const parsed: unknown = await response.json();
        // A JSON null or scalar body is no error object; reading .message on it would throw.
        errorData =
          parsed && typeof parsed === "object"
            ? (parsed as ApiError)
            : fallbackError;
      } catch {
        errorData = fallbackError;
      }

      // APSO_TOKEN is not refreshed: a 401 means the server rejected it.
      if (response.status === 401 && !skipAuth && credentials.read()?.source === "env") {
        throw new ApiClientError(
          "The server rejected APSO_TOKEN (401). Check the token, or unset APSO_TOKEN and run 'apso login'.",
          401
        );
      }

      // Handle 401 - try refresh once
      if (response.status === 401 && attempt === 0 && !skipAuth) {
        const refreshed = await refreshAccessToken();
        if (refreshed) {
          // Retry with the new token
          const token = credentials.read()?.tokens.accessToken;
          requestHeaders.Authorization = token
            ? `Bearer ${token}`
            : requestHeaders.Authorization;

          continue;
        }
        throw new ApiClientError(
          "Session expired. Please run 'apso login' again.",
          401
        );
      }

      // Handle rate limiting
      if (response.status === 429) {
        const retryAfter = response.headers.get("retry-after");
        const waitTime = retryAfter
          ? Number.parseInt(retryAfter, 10) * 1000
          : getBackoffDelay(attempt);
        await sleep(waitTime);
        continue;
      }

      // Handle server errors with retry
      if (response.status >= 500) {
        // The BFF returns its message in `.error`; the backend uses `.message`.
        const serverError = new ApiClientError(
          pickMessage(errorData, "Server error"),
          response.status,
          errorData.details
        );
        // A POST or PATCH may already have run on the server; do not send it again.
        if (!retryOnFailure) {
          throw serverError;
        }

        lastError = serverError;
        await sleep(getBackoffDelay(attempt));
        continue;
      }

      // Client errors - don't retry
      const limit = extractLimitInfo(errorData);
      // The app's API routes put their sentence in `.error`; the backend uses `.message`.
      const clientError = new ApiClientError(
        limit.message || pickMessage(errorData, "Request failed"),
        response.status,
        errorData.details
      );
      clientError.code = limit.code;
      clientError.upgradeUrl = limit.upgradeUrl;
      throw clientError;
    } catch (error) {
      if (error instanceof ApiClientError) {
        throw error;
      }

      // Handle abort/timeout
      if (isAbortError(error)) {
        const timeoutError = new ApiClientError("Request timeout", 408);
        // A timed-out POST or PATCH may still complete on the server; do not send it again.
        if (!retryOnFailure) {
          throw timeoutError;
        }

        lastError = timeoutError;
        continue;
      }

      // Network errors
      const networkError = new ApiClientError(
        error instanceof Error ? error.message : "Network error",
        0
      );
      // The connection can drop after the server ran a POST or PATCH; do not send it again.
      if (!retryOnFailure) {
        throw networkError;
      }

      lastError = networkError;
      await sleep(getBackoffDelay(attempt));
    }
  }

  throw lastError || new ApiClientError("Request failed after retries", 500);
}
/* eslint-enable no-await-in-loop */

/**
 * Get CLI version for User-Agent header
 */
function getCliVersion(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pkg = require("../../../package.json");
    return pkg.version;
  } catch {
    return "0.0.0";
  }
}

/**
 * Platform API client with typed methods
 */
export const api = {
  /**
   * Make a GET request
   */
  get<T>(path: string, options?: Omit<ApiRequestOptions, "method" | "body">) {
    return apiRequest<T>(path, { ...options, method: "GET" });
  },

  /**
   * Make a POST request
   */
  post<T>(
    path: string,
    body?: unknown,
    options?: Omit<ApiRequestOptions, "method" | "body">
  ) {
    return apiRequest<T>(path, { ...options, method: "POST", body });
  },

  /**
   * Make a PUT request
   */
  put<T>(
    path: string,
    body?: unknown,
    options?: Omit<ApiRequestOptions, "method" | "body">
  ) {
    return apiRequest<T>(path, { ...options, method: "PUT", body });
  },

  /**
   * Make a PATCH request
   */
  patch<T>(
    path: string,
    body?: unknown,
    options?: Omit<ApiRequestOptions, "method" | "body">
  ) {
    return apiRequest<T>(path, { ...options, method: "PATCH", body });
  },

  /**
   * Make a DELETE request
   */
  delete<T>(path: string, options?: Omit<ApiRequestOptions, "method">) {
    return apiRequest<T>(path, { ...options, method: "DELETE" });
  },
};
