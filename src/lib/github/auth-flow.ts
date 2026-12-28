import { exec, execFile } from "child_process";
import { ApiClientError } from "../api/client";
import { githubApi } from "../api/services";
import type { GitHubConnection } from "../api/types";
import { globalConfig } from "../config";

export type GithubConnectionState = GitHubConnection & {
  connectionId?: string;
};

export interface GithubAuthorizeUrlOptions {
  webUrl?: string;
  workspaceId: string;
  workspaceSlug?: string;
  serviceId?: string;
  reauth?: boolean;
}

export interface EnsureGithubConnectionOptions {
  workspaceId: string;
  workspaceSlug?: string;
  serviceId?: string;
  force?: boolean;
  repoFullName?: string;
  timeoutSeconds?: number;
  pollIntervalMs?: number;
  log: (message?: string) => void;
  openUrl?: (url: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  confirmAfterAuth?: () => Promise<boolean>;
}

export interface ConnectRepoRecoveryOptions {
  serviceId: string;
  connectionId: string;
  repoFullName: string;
  workspaceId: string;
  workspaceSlug?: string;
  timeoutSeconds?: number;
  pollIntervalMs?: number;
  log: (message?: string) => void;
  openUrl?: (url: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_TIMEOUT_SECONDS = 300;
const DEFAULT_POLL_INTERVAL_MS = 3000;

const GITHUB_ACCESS_ERROR_PATTERNS = [
  /oauth app access restrictions/i,
  /organization has enabled/i,
  /resource not accessible/i,
  /do not have sufficient access/i,
  /bad credentials/i,
  /requires authentication/i,
  /failed to connect repository:\s*not found/i,
  /failed to connect repository:.*forbidden/i,
  /must have push access/i,
  /repository access/i,
];

/**
 * Pause execution for a set duration in milliseconds.
 *
 * @param {number} ms - Milliseconds to wait.
 * @returns {Promise<void>} Resolves after the timer completes.
 */
export const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Open a URL in the system browser on a best-effort basis.
 *
 * @param {string} url - The URL to open.
 * @returns {Promise<void>} Resolves once launch finishes or fails.
 */
export function openBrowserUrl(url: string): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === "darwin") {
      execFile("open", [url], () => resolve());
      return;
    }
    if (process.platform === "win32") {
      exec(`start "" "${url}"`, () => resolve());
      return;
    }
    execFile("xdg-open", [url], () => resolve());
  });
}

/**
 * Check if the CLI runs inside CI where no browser user exists.
 *
 * @returns {boolean} True when CI is enabled.
 */
export function isCiEnvironment(): boolean {
  return process.env.CI === "true" || process.env.CI === "1";
}

/**
 * Build the Apso web URL that starts GitHub authorization.
 *
 * @param {GithubAuthorizeUrlOptions} opts - Workspace and optional service metadata.
 * @returns {string} Full Apso authorization URL.
 */
export function buildGithubAuthorizeUrl(
  opts: GithubAuthorizeUrlOptions
): string {
  const base = (opts.webUrl || globalConfig.read().webUrl).replace(/\/+$/, "");
  const url = new URL(`${base}/api/github/authorize`);
  url.searchParams.set("workspaceId", String(opts.workspaceId));
  if (opts.workspaceSlug) {
    url.searchParams.set("workspaceSlug", opts.workspaceSlug);
  }
  if (opts.serviceId) {
    url.searchParams.set("serviceId", String(opts.serviceId));
  }
  if (opts.reauth) {
    url.searchParams.set("reauth", "1");
  }
  return url.toString();
}

/**
 * Extract the owner segment from an owner/repo string.
 *
 * @param {string} repoFullName - Full repository name (owner/repo).
 * @returns {string | undefined} The owner segment if valid.
 */
export function extractRepoOwner(repoFullName: string): string | undefined {
  const [owner, repo] = repoFullName.split("/");
  if (!owner || !repo) return undefined;
  return owner;
}

/**
 * Detect GitHub authorization or organization restriction errors.
 *
 * @param {unknown} error - Thrown error from an API call.
 * @returns {boolean} True when GitHub re-authorization through Apso can resolve it.
 */
export function isGithubAccessError(error: unknown): boolean {
  if (
    error instanceof ApiClientError &&
    error.statusCode === 403 &&
    !error.isLimitError()
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return GITHUB_ACCESS_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Check whether the active GitHub connection can see a target repository.
 *
 * @param {string} connectionId - Active GitHub connection ID.
 * @param {string} repoFullName - Full repository name (owner/repo).
 * @returns {Promise<boolean>} True if the repository is visible.
 */
export async function canAccessRepo(
  connectionId: string,
  repoFullName: string
): Promise<boolean> {
  const repoName = repoFullName.split("/")[1] || repoFullName;
  const result = await githubApi.listRepos("", {
    connectionId,
    pageSize: 100,
    search: repoName,
  });
  const target = repoFullName.toLowerCase();
  return result.data.some((repo) => repo.fullName.toLowerCase() === target);
}

/**
 * Print the Apso GitHub authorization URL and launch the browser when allowed.
 *
 * @param {object} opts - Output logger, URL, reason text, and browser opener.
 * @returns {Promise<void>} Resolves once browser launch finishes.
 */
async function presentAuthorizeLink(opts: {
  authorizeUrl: string;
  reason?: string;
  log: (message?: string) => void;
  openUrl: (url: string) => Promise<void>;
}): Promise<void> {
  if (opts.reason) {
    opts.log(opts.reason);
  }
  opts.log("");
  opts.log("Open this Apso link to authorize GitHub:");
  opts.log(`  ${opts.authorizeUrl}`);
  opts.log("");
  opts.log("Sign in to the Apso web app in your browser if prompted.");
  opts.log("");
  await opts.openUrl(opts.authorizeUrl);
}

/**
 * Ensure a workspace GitHub connection exists, or start browser authorization via Apso.
 *
 * @param {EnsureGithubConnectionOptions} opts - Connection and polling options.
 * @returns {Promise<GithubConnectionState>} Active GitHub connection with connectionId.
 */
export async function ensureGithubConnection(
  opts: EnsureGithubConnectionOptions
): Promise<GithubConnectionState> {
  const timeoutSeconds = opts.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const openUrl = opts.openUrl ?? openBrowserUrl;
  const sleep = opts.sleep ?? defaultSleep;

  const existing = await githubApi.getConnection();
  const alreadyConnected = Boolean(existing.connected && existing.connectionId);

  if (alreadyConnected && !opts.force) {
    return existing;
  }

  const authorizeUrl = buildGithubAuthorizeUrl({
    workspaceId: opts.workspaceId,
    workspaceSlug: opts.workspaceSlug,
    serviceId: opts.serviceId,
    reauth: alreadyConnected,
  });

  if (isCiEnvironment()) {
    throw new Error(
      `GitHub authorization is required. Open ${authorizeUrl} to authorize GitHub through Apso, then re-run this command.`
    );
  }

  const owner = opts.repoFullName
    ? extractRepoOwner(opts.repoFullName)
    : undefined;
  const reason = alreadyConnected
    ? owner
      ? `Re-authorize GitHub through Apso to grant access to "${owner}".`
      : "Re-authorize GitHub through Apso."
    : "GitHub is not connected to this workspace.";

  await presentAuthorizeLink({
    authorizeUrl,
    reason,
    log: opts.log,
    openUrl,
  });

  if (alreadyConnected && !opts.repoFullName && opts.confirmAfterAuth) {
    const confirmed = await opts.confirmAfterAuth();
    if (!confirmed) {
      throw new Error(
        `GitHub re-authorization did not finish. Visit ${authorizeUrl} when ready.`
      );
    }
    const refreshed = await githubApi.getConnection();
    if (refreshed.connected && refreshed.connectionId) {
      return refreshed;
    }
  }

  opts.log("Wait for GitHub authorization in the browser...");
  const deadline = Date.now() + timeoutSeconds * 1000;

  /* eslint-disable no-await-in-loop */
  while (Date.now() < deadline) {
    await sleep(pollIntervalMs);
    try {
      const conn = await githubApi.getConnection();
      if (!conn.connected || !conn.connectionId) {
        continue;
      }
      if (opts.repoFullName) {
        const accessible = await canAccessRepo(
          conn.connectionId,
          opts.repoFullName
        );
        if (!accessible) {
          continue;
        }
      }
      return conn;
    } catch {
      // Transient API error; retry until timeout.
    }
  }
  /* eslint-enable no-await-in-loop */

  throw new Error(
    `Timed out after ${timeoutSeconds}s. Complete GitHub authorization at ${authorizeUrl}, then re-run this command.`
  );
}

/**
 * Connect a GitHub repository to a service.
 * If GitHub blocks access due to organization OAuth restrictions or permissions,
 * present the Apso authorization link and retry until connection succeeds.
 *
 * @param {ConnectRepoRecoveryOptions} opts - Repository connect and recovery options.
 * @returns {Promise<{ connectionId: string }>} Connection ID used to link the repository.
 */
export async function connectRepoWithAuthRecovery(
  opts: ConnectRepoRecoveryOptions
): Promise<{ connectionId: string }> {
  const timeoutSeconds = opts.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const openUrl = opts.openUrl ?? openBrowserUrl;
  const sleep = opts.sleep ?? defaultSleep;

  try {
    await githubApi.connectRepo(
      opts.serviceId,
      opts.connectionId,
      opts.repoFullName
    );
    return { connectionId: opts.connectionId };
  } catch (error: unknown) {
    if (!isGithubAccessError(error)) {
      throw error;
    }

    const authorizeUrl = buildGithubAuthorizeUrl({
      workspaceId: opts.workspaceId,
      workspaceSlug: opts.workspaceSlug,
      serviceId: opts.serviceId,
      reauth: true,
    });
    const owner = extractRepoOwner(opts.repoFullName);
    const ownerNote = owner
      ? `The "${owner}" organization or repository blocked Apso access.`
      : `Apso lacks GitHub access to "${opts.repoFullName}".`;

    if (isCiEnvironment()) {
      throw new Error(
        `${ownerNote} Open ${authorizeUrl} to authorize GitHub through Apso, then re-run this command.`
      );
    }

    await presentAuthorizeLink({
      authorizeUrl,
      reason: `${ownerNote} Authorize GitHub through Apso to continue.`,
      log: opts.log,
      openUrl,
    });

    opts.log(`Wait for GitHub access to ${opts.repoFullName}...`);
    const deadline = Date.now() + timeoutSeconds * 1000;
    let activeConnectionId = opts.connectionId;

    /* eslint-disable no-await-in-loop */
    while (Date.now() < deadline) {
      await sleep(pollIntervalMs);
      try {
        const latest = await githubApi.getConnection();
        if (latest.connected && latest.connectionId) {
          activeConnectionId = latest.connectionId;
        }
        await githubApi.connectRepo(
          opts.serviceId,
          activeConnectionId,
          opts.repoFullName
        );
        return { connectionId: activeConnectionId };
      } catch (retryError: unknown) {
        if (!isGithubAccessError(retryError)) {
          throw retryError;
        }
      }
    }
    /* eslint-enable no-await-in-loop */

    throw new Error(
      `Timed out after ${timeoutSeconds}s while connecting ${opts.repoFullName}. Complete GitHub authorization at ${authorizeUrl}, then re-run this command.`
    );
  }
}
