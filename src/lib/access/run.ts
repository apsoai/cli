/**
 * Run the access rule cases on a project:
 * - Local mode: start the service the way `apso test smoke` does, point its
 *   token check at a local issuer, and report rule by rule.
 * - Deployed mode (`deployed.url`): do not start a local service; send HTTP
 *   requests to the public URL of a deployed service, including platform
 *   gateway cases R15 to R20.
 */

// eslint-disable-next-line node/no-missing-import
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
// eslint-disable-next-line node/no-missing-import
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AuthConfig, authProviders, resolveJwtAuth } from "../types/auth";
import { mcpScopeConfig } from "../guards";
import { STORAGE_PERMISSIONS, hostedStorageBuckets, typescriptStorageBucket } from "../hosted-storage";
import { StorageConfig } from "../storage";
import { Entity } from "../types/entity";
import { TargetLanguage } from "../types/generator";
import { RelationshipMap } from "../types/relationship";
import { SMOKE_KEY, Step, smokeTest } from "../verify";
import { McpClient, buildModel, call, runAccessCases, runStorageCases as runPythonStorageCases } from "./cases";
import { CaseResult, Language, RULES, createReport } from "./report";
import {
  accessRequestLogChecks,
  hasGeneratedRequestLogging,
} from "./request-logs";
import { StorageApi, runStorageCases as runGoStorageCases, startStorageApi } from "./storage";
import { StorageStub, startStorageStub } from "./storage-stub";
import { Issuer, sign, startIssuer } from "./tokens";

export const GATEWAY_RULES = ["R15", "R16", "R17", "R18", "R19", "R20"] as const;

const OPENAPI_PATHS = [
  "/api-json",
  "/docs-json",
  "/openapi.json",
  "/swagger.json",
];

/** An MCP client for the cases, over the service's /mcp endpoint. */
export async function connectMcp(base: string, headers: Record<string, string>): Promise<McpClient> {
  const client = new Client({ name: "apso-access", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
  return {
    listTools: async () => {
      const { tools } = await client.listTools();
      return tools.map((tool) => tool.name);
    },
    callTool: async (name, args) => {
      const result: any = await client.callTool({ name, arguments: args });
      const text: string = result.content?.[0]?.text ?? "";
      if (result.isError) return { error: text || "refused" };
      try {
        return { json: JSON.parse(text) };
      } catch {
        return { json: undefined };
      }
    },
  };
}

export interface AccessLine {
  id: string;
  rule: string;
  /** pass, FAIL, or why the rule has no result here. */
  result: string;
  cases: number;
  detail: string;
}

export interface AccessResult {
  ok: boolean;
  /** Build, start, config, and local request log checks. */
  steps: Step[];
  lines: AccessLine[];
  failures: CaseResult[];
  notes: string[];
}

export interface DeployedAccessOptions {
  /** Public base URL of the deployed service. */
  url: string;
  /** Valid API key for the deployed service (from APSO_ACCESS_API_KEY). */
  apiKey?: string;
  /** Valid API key for a second service (from APSO_ACCESS_OTHER_SERVICE_API_KEY). */
  otherServiceApiKey?: string;
  /** Optional valid user JWT bearer token (from APSO_ACCESS_USER_TOKEN). */
  userToken?: string;
  /** Optional signed x-apso-service-token for another service (from APSO_ACCESS_OTHER_SERVICE_TOKEN). */
  otherServiceToken?: string;
  /** Optional direct origin URL bypassing the gateway (from APSO_ACCESS_DIRECT_URL). */
  directUrl?: string;
  /** Optional protected GET route used when no .apsorc is loaded. */
  probeRoute?: string;
}

export interface AccessOptions {
  storage?: StorageConfig;
  skipBuild?: boolean;
  language?: TargetLanguage;
  auth?: AuthConfig;
  rootFolder?: string;
  apiType?: string;
  log?: (line: string) => void;
  /** When set, test the deployed service URL instead of starting a local service. */
  deployed?: DeployedAccessOptions;
}

const BUILD_TIME = new Set(["R26", "R27"]);

/** Remove every secret value from text before logging or returning output. */
export function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

function normalizeHttpUrl(raw: string, flagName: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, error: `Invalid ${flagName}: URL must use http:// or https://.` };
    }
    return { ok: true, url: trimmed.replace(/\/+$/, "") };
  } catch {
    return { ok: false, error: `Invalid ${flagName}: must be a valid http:// or https:// URL.` };
  }
}

async function discoverProbeRoute(base: string, key: Record<string, string>): Promise<string | undefined> {
  for (const docPath of OPENAPI_PATHS) {
    // eslint-disable-next-line no-await-in-loop
    const res = await call("GET", `${base}${docPath}`, { headers: key });
    if (res.status !== 200 || !res.json || typeof res.json.paths !== "object") continue;
    for (const [routePath, methods] of Object.entries(res.json.paths as Record<string, any>)) {
      if (
        routePath === "/health" ||
        routePath.startsWith("/.well-known") ||
        routePath.includes("{") ||
        routePath.includes(":")
      ) {
        continue;
      }
      if (methods && typeof methods === "object" && "get" in methods) {
        return routePath.startsWith("/") ? routePath : `/${routePath}`;
      }
    }
  }
  return undefined;
}

function configFailure(message: string, notes: string[] = []): AccessResult {
  return {
    ok: false,
    steps: [{ name: "config", ok: false, output: message }],
    lines: [],
    failures: [],
    notes,
  };
}

async function runDeployedAccessTest(
  entities: Entity[],
  relationships: RelationshipMap,
  lang: Language,
  auth: AuthConfig | undefined,
  log: ((line: string) => void) | undefined,
  deployed: DeployedAccessOptions
): Promise<AccessResult> {
  const notes: string[] = [];
  const parsedUrl = normalizeHttpUrl(deployed.url, "--url");
  if (!parsedUrl.ok) return configFailure(parsedUrl.error, notes);

  const apiKey = deployed.apiKey?.trim() ?? "";
  const otherServiceApiKey = deployed.otherServiceApiKey?.trim() ?? "";
  const missing: string[] = [];
  if (!apiKey) missing.push("APSO_ACCESS_API_KEY");
  if (!otherServiceApiKey) missing.push("APSO_ACCESS_OTHER_SERVICE_API_KEY");
  if (missing.length > 0) {
    return configFailure(
      `Missing required environment variable(s) for deployed mode: ${missing.join(", ")}.`,
      notes
    );
  }
  if (apiKey === otherServiceApiKey) {
    return configFailure(
      "APSO_ACCESS_OTHER_SERVICE_API_KEY must belong to a second service and differ from APSO_ACCESS_API_KEY.",
      notes
    );
  }

  let directUrl: string | undefined;
  if (deployed.directUrl?.trim()) {
    const parsedDirect = normalizeHttpUrl(deployed.directUrl, "APSO_ACCESS_DIRECT_URL");
    if (!parsedDirect.ok) return configFailure(parsedDirect.error, notes);
    directUrl = parsedDirect.url;
  }

  const userToken = deployed.userToken?.trim() || undefined;
  const otherServiceToken = deployed.otherServiceToken?.trim() || undefined;
  const secrets = [apiKey, otherServiceApiKey, userToken, otherServiceToken].filter(
    (value): value is string => Boolean(value && value.length >= 4)
  );
  const safeLog = log ? (line: string) => log(redactSecrets(line, secrets)) : () => null;
  const report = createReport(lang, safeLog);

  const providers = authProviders(auth);
  const model = buildModel(
    entities,
    relationships,
    lang,
    providers.find((p) => p.permissionEntity) ?? providers[0]
  );
  const key = { "x-api-key": apiKey };

  let probeRoute: string | undefined = model.entities[0]?.route;
  if (!probeRoute) {
    const explicit = deployed.probeRoute?.trim();
    if (explicit) {
      probeRoute = explicit.startsWith("/") ? explicit : `/${explicit}`;
    } else {
      probeRoute = await discoverProbeRoute(parsedUrl.url, key);
    }
    if (!probeRoute) {
      return configFailure(
        "No .apsorc entities found and no OpenAPI route discovered. Pass --schema <path> or --route <path> (or set APSO_ACCESS_ROUTE).",
        notes
      );
    }
    notes.push(`No .apsorc entities loaded. Running gateway checks against ${probeRoute}.`);
  }

  const badTokens =
    providers.length > 0
      ? [
          { label: "garbage bearer token", headers: { authorization: "Bearer not.a.jwt" } },
          {
            label: 'bearer token with alg "none"',
            headers: { authorization: `Bearer ${sign({ sub: "user_1" }, "none", "")}` },
          },
        ]
      : undefined;

  await runAccessCases({
    base: parsedUrl.url,
    model,
    t: report.checker(lang),
    key,
    badTokens,
    log: safeLog,
    warn: (line) => notes.push(redactSecrets(`Warning (not a rule failure): ${line}`, secrets)),
    gateway: {
      otherServiceKey: { "x-api-key": otherServiceApiKey },
      ...(otherServiceToken ? { otherServiceToken: { "x-apso-service-token": otherServiceToken } } : {}),
      ...(userToken ? { userToken: { authorization: `Bearer ${userToken}` } } : {}),
      probeRoute,
      directUrl,
      secrets,
    },
  });

  const steps: Step[] = [{ name: "target", ok: true }];
  const problems = report.problems();
  if (problems.length > 0) {
    steps.push({ name: "suite", ok: false, output: redactSecrets(problems.join("\n"), secrets) });
  }

  const lines = report.rows().map((row): AccessLine => {
    const rule = RULES.find((r) => r.id === row.id)!;
    const cases = row.passed + row.failed;
    let [outcome, detail] = [row.result, ""];
    if (cases === 0) {
      if (row.status === "pending") [outcome, detail] = ["pending", `Not built yet (${rule.issue}).`];
      else if (row.status === "refused") [outcome, detail] = ["n/a", `apso generate refuses this feature for ${lang}.`];
      else if (BUILD_TIME.has(row.id) || row.status === "na") [outcome, detail] = ["n/a", "Checked by apso generate, not at run time."];
      else if (rule.platform) [outcome, detail] = ["FAIL", "Gateway rule ran no case in deployed mode."];
      else [outcome, detail] = ["not run", "Needs local sign-in issuer or schema support."];
    }
    return { id: row.id, rule: row.rule, result: outcome, cases, detail };
  });

  const failures = report.results
    .filter((c) => !c.pass)
    .map((c) => ({
      ...c,
      detail: c.detail ? redactSecrets(c.detail, secrets) : undefined,
    }));

  const gatewayOk = GATEWAY_RULES.every(
    (id) => lines.find((line) => line.id === id)?.result === "pass"
  );

  return {
    ok: failures.length === 0 && problems.length === 0 && gatewayOk,
    steps,
    lines,
    failures,
    notes: notes.map((note) => redactSecrets(note, secrets)),
  };
}

export async function accessTest(
  projectDir: string,
  entities: Entity[],
  relationships: RelationshipMap,
  { skipBuild = false, language = "typescript", auth, rootFolder, apiType, storage, log, deployed }: AccessOptions = {}
): Promise<AccessResult> {
  const lang = language as Language;
  if (deployed) {
    return runDeployedAccessTest(entities, relationships, lang, auth, log, deployed);
  }

  const report = createReport(lang, log ?? (() => null));
  const notes: string[] = [];
  let issuer: Issuer | undefined;
  let stub: StorageStub | undefined;
  const bucket = language === "typescript" ? typescriptStorageBucket(auth, storage) : undefined;
  // Every provider is a JWT provider. AUTH_JWT_ISSUER and AUTH_JWKS_URI point
  // the first listed one at the local issuer, so test users sign in through it.
  const providers = authProviders(auth);
  if (providers.length > 0) {
    const scope = language === "typescript" && providers.some((provider) => provider.scopes)
      ? [...mcpScopeConfig(entities).supported, ...(bucket === undefined ? [] : STORAGE_PERMISSIONS)].join(" ")
      : undefined;
    issuer = await startIssuer(resolveJwtAuth(providers[0]), scope);
  }
  else notes.push("This project has no auth block, so there are no user callers. Only the rules for API keys ran.");
  if (providers.length > 1)
    notes.push(`auth lists ${providers.length} providers. Test users sign in through the first ("${providers[0].provider}").`);

  const model = buildModel(entities, relationships, lang, providers.find((p) => p.permissionEntity) ?? providers[0]);
  const key = { "x-api-key": SMOKE_KEY };
  // The storage tools use a local stub in place of the platform, in the languages that enforce the policies.
  let buckets: string[] = [];
  if (language === "typescript" && bucket !== undefined) buckets = [bucket];
  if (language === "python") buckets = hostedStorageBuckets(auth, storage);
  // The Go service enforces the storage policies (R36 to R38) against its own local storage API.
  const goBuckets = language === "go" ? hostedStorageBuckets(auth, storage) : [];
  let storageApi: StorageApi | undefined;
  let result;
  try {
    if (buckets.length > 0) stub = await startStorageStub(buckets, ["default"]);
    if (goBuckets.length > 0) storageApi = await startStorageApi(goBuckets);
    result = await smokeTest(projectDir, entities, relationships, {
      skipBuild,
      language,
      // These values replace the values of the project .env, so no request goes to the platform.
      env: { ...issuer?.env, ...stub?.env, ...storageApi?.env },
      check: async (base, done, readStdout) => {
        if (
          rootFolder && apiType?.toLowerCase() === "rest" &&
          hasGeneratedRequestLogging(projectDir, rootFolder, language)
        ) {
          const steps = await accessRequestLogChecks(base, model.entities, key, readStdout);
          for (const step of steps) done(step);
        }
        await runAccessCases({
          base,
          model,
          t: report.checker(language),
          key,
          user: issuer?.user,
          // A token for the MCP address smokeTest starts the service with
          // (MCP_RESOURCE_URL), or for the one the env passed below sets.
          agent: issuer ? (caller) => issuer!.agent(issuer!.env.MCP_RESOURCE_URL ?? `${base}/mcp`, caller) : undefined,
          roles: issuer?.roles,
          badTokens: issuer?.badTokens(),
          mcp: (headers) => connectMcp(base, headers),
          storage: stub && language === "typescript" ? { policies: storage?.buckets[0].policies ?? [], stub } : undefined,
          log,
          warn: (line) => notes.push(`Warning (not a rule failure): ${line}`),
        });
        if (issuer && stub && language === "python")
          await runPythonStorageCases({
            t: report.checker(language),
            buckets: storage?.buckets ?? [],
            stub,
            user: issuer.user,
            mcp: (headers) => connectMcp(base, headers),
            userIdClaim: resolveJwtAuth(providers[0]).claims.userId,
            note: (line) => notes.push(line),
          });
        if (storageApi && storage && issuer && language === "go")
          await runGoStorageCases({
            api: storageApi,
            storage,
            t: report.checker(language),
            user: issuer.user,
            userIdClaim: resolveJwtAuth(providers[0]).claims.userId,
            mcp: (headers) => connectMcp(base, headers),
          });
      },
    });
  } finally {
    storageApi?.close();
    issuer?.close();
    stub?.close();
  }
  const ran = result.steps.some((s) => s.name === "start" && s.ok);
  if (!ran) return { ok: result.ok && result.steps[0]?.name === "skipped", steps: result.steps, lines: [], failures: [], notes };

  const lines = report.rows().map((row): AccessLine => {
    const rule = RULES.find((r) => r.id === row.id)!;
    const cases = row.passed + row.failed;
    let [outcome, detail] = [row.result, ""];
    if (cases === 0) {
      if (rule.platform) [outcome, detail] = ["n/a", `Platform only. ${rule.platform}`];
      else if (row.status === "pending") [outcome, detail] = ["pending", `Not built yet (${rule.issue}).`];
      else if (row.status === "refused") [outcome, detail] = ["n/a", `apso generate refuses this feature for ${language}.`];
      else if (BUILD_TIME.has(row.id) || row.status === "na") [outcome, detail] = ["n/a", "Checked by apso generate, not at run time."];
      else [outcome, detail] = ["not run", "Nothing in this schema calls for it, or it needs user sign-in."];
    }
    return { id: row.id, rule: row.rule, result: outcome, cases, detail };
  });
  const failures = report.results.filter((c) => !c.pass);
  return { ok: result.ok && failures.length === 0, steps: result.steps, lines, failures, notes };
}
