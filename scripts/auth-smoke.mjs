#!/usr/bin/env node
/**
 * End-to-end auth check for generated services, one language per run.
 *
 * Scaffolds a project with the CLI from this checkout, then for a service
 * with no auth block and for each sign-in provider (Auth0, Clerk, Cognito,
 * generic JWT) regenerates it, starts it on a fresh Postgres database, and
 * checks that:
 *   - the API key check built into every service follows the access rules in
 *     apsoai/cli#208 (cases are named with their rule, R0 to R17): nothing
 *     configured refuses everything; APSO_API_KEY accepts those keys and no
 *     other; the platform gateway's service token is verified; a key that
 *     fails is refused even next to a valid user token; a key caller reaches
 *     every route and every tenant's rows
 *   - a 401 says why only when APSO_LOCAL=1 and the service is not on Lambda,
 *     and always carries a request id
 *   - requests without valid credentials get 401 (missing, garbage, expired,
 *     wrong issuer, wrong audience, wrong signing key, alg "none", HS256
 *     signed with the public key, no subject)
 *   - a valid token can list, create, read and delete rows
 *   - /health stays public
 *   - scopeBy keeps each tenant to its own rows, overrides a tenant id sent in
 *     a create body, and refuses a caller with no tenant
 *   - permissions refuse a role outside the list, directly and
 *     through a loaded relation, and allow a role in it; a RolePermission row added by an
 *     owner grants a permission in that tenant only; a member cannot grant
 *     itself; a permission in the token is honored; a hand-written route that
 *     names its own permission (invoice:approve) is held to it the same ways
 *   - mcp serves only the opted-in operations as tools at /mcp,
 *     and a tool call meets the same auth, permission and scope guards as REST
 *   - a service has one MCP address per audience (apsoai/cli#232):
 *     /mcp/internal for service callers, with or without sign-in, and /mcp
 *     for signed-in users only.
 *   - with the better-auth provider, the auth entities (user, account,
 *     session, verification, membership) answer a service caller only: not a
 *     signed-in user, a join from another entity or an MCP tool
 *   - no query parameter or body field reaches another tenant's rows (the
 *     schema-driven cases in src/lib/access/cases.ts, shared with
 *     `apso test access`)
 *   - TypeScript, Python and Go services accept the PostgREST query syntax only: each
 *     nestjsx parameter is a 400, a list is a JSON array with a Content-Range
 *     header whose count covers the caller's rows only, and the MCP list tool
 *     supports PostgREST list arguments.
 *   - Go with apiType "Graphql" (apsoai/cli#318): POST /api/graphql meets the
 *     same sign-in, permission, auth-entity and tenant checks as REST
 *   - Go with storage buckets (apsoai/cli#471): the file tools on /mcp use the
 *     tenant "default", and the operator session and the signing key stay secret
 *   - Go with storage policies (apsoai/cli#510, leg storage-policies): each file
 *     tool call needs a policy of the bucket in .apsorc, and a folder policy
 *     keeps a user to its folder
 *   - a hand-written TypeScript route marked @Scoped('<Entity>') gets the
 *     tenant checks of that entity's generated routes (apsoai/cli#312)
 *   - in a Python service, a hand-written router outside the generated one
 *     keeps each tenant to its own rows through scoped() and ScopedQuery,
 *     and scoped() on an entity with no scopeBy stops the service at start-up
 *     (apsoai/cli#314)
 *   - the storage policies of a TypeScript service (apsoai/cli#512) decide on
 *     each file tool call
 *   - the storage tools of a service with buckets (apsoai/cli#485) work on /mcp
 *     in a new service, after a regeneration and in an existing service, and
 *     keep each user to the storage grants. Each language uses the storage
 *     tenant "default". The platform storage API is a local stub
 *     (src/lib/access/storage-stub.ts)
 *   - the storage tools of a Python service enforce the storage policies of
 *     .apsorc (apsoai/cli#511), and `apso test access` proves these rules
 *   - `apso generate` refuses a schema it cannot enforce
 *   - apso generate writes the access marker (.apso/manifest.json) and git
 *     does not ignore it
 *   - a service generated with "apiType": "graphql" (Python: apsoai/cli#317,
 *     TypeScript: apsoai/cli#316) holds each query and mutation to the same
 *     key, sign-in, permission and tenant rules as the REST route for it
 *   - the request log (TypeScript, @apso/logging) has one line per request
 *     with the caller, the request id and why a guard refused, from the
 *     server entry point and from the Lambda handler
 *
 * Every case is named with the rule it proves from src/lib/access/rules.json
 * (apsoai/cli#208). The run ends with a per-rule table and fails when a rule
 * has no case or a case names no rule.
 *
 * Better Auth is the exception to the next paragraph: its tokens come from a
 * real Better Auth server (scripts/better-auth-issuer.mjs; better-auth is
 * installed from npm into the work folder), and its session cookies and
 * session tokens are refused.
 *
 * Tokens are minted locally with the claim shapes each provider issues, signed
 * by a key this script serves as a JWKS. Service tokens are signed the way the
 * platform gateway signs them (ES256), with a key served as a second JWKS.
 *
 * Usage: node scripts/auth-smoke.mjs <typescript|python|go> [provider...]
 * APSO_CRUD_TARBALL, APSO_CRUD_CORE_TARBALL, APSO_CRUD_REQUEST_TARBALL,
 * APSO_CRUD_TYPEORM_TARBALL, APSO_POSTGREST_REQUEST_TARBALL, APSO_MCP_TARBALL
 * and APSO_LOGGING_TARBALL test unreleased builds of those libraries (npm
 * pack output) in the TypeScript service.
 * Needs: `npm run build` first; psql; AUTH_SMOKE_DATABASE_URL pointing at a
 * Postgres server whose user can create databases, e.g.
 * postgres://postgres:postgres@127.0.0.1:5432. Go needs go; Python needs
 * PYTHON (default python3) at 3.11 or later.
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
// The rule list, the per-rule record and the cases that follow from a schema
// are part of the CLI (src/lib/access), so `apso test access` runs the same ones.
import access from "../dist/lib/access/index.js";
import authTypes from "../dist/lib/types/auth.js";
import parser from "../dist/lib/apsorc-parser.js";
import { mutate } from "./access-mutations.mjs";

const language = process.argv[2];
const only = process.argv.slice(3);
if (!["typescript", "python", "go"].includes(language)) {
  console.error("usage: node scripts/auth-smoke.mjs <typescript|python|go> [provider...]");
  process.exit(2);
}
const PG = (process.env.AUTH_SMOKE_DATABASE_URL || "").replace(/\/+$/, "");
if (!PG) {
  console.error("Set AUTH_SMOKE_DATABASE_URL, e.g. postgres://postgres:postgres@127.0.0.1:5432");
  process.exit(2);
}
// Unreleased library builds to install into the generated TypeScript service.
const TARBALLS = {
  "@apso/crud": "APSO_CRUD_TARBALL",
  "@apso/crud-core": "APSO_CRUD_CORE_TARBALL",
  "@apso/crud-request": "APSO_CRUD_REQUEST_TARBALL",
  "@apso/crud-typeorm": "APSO_CRUD_TYPEORM_TARBALL",
  "@apso/postgrest-request": "APSO_POSTGREST_REQUEST_TARBALL",
  "@apso/mcp": "APSO_MCP_TARBALL",
  "@apso/logging": "APSO_LOGGING_TARBALL",
};
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "run");
const NEW_TEST_PROJECT = path.join(path.dirname(fileURLToPath(import.meta.url)), "new-test-project.mjs");
const PYTHON = process.env.PYTHON || "python3";

// ---------- process helpers ----------

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.status !== 0)
    throw new Error(`${cmd} ${args.join(" ")} failed:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

const psql = (db, sql) =>
  sh("psql", [`${PG}/${db}`, "-q", "-v", "ON_ERROR_STOP=1", "-Atc", sql]).trim();

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, url, { headers = {}, body } = {}) {
  try {
    const res = await fetch(url, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, text, json, requestId: res.headers.get("x-request-id"), headers: res.headers };
  } catch (e) {
    return { status: 0, text: String(e), json: undefined, requestId: null };
  }
}

// ---------- token minting ----------

const b64url = (v) =>
  Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
const keyPair = () => crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const signing = keyPair();
const impostor = keyPair();
const edSigning = crypto.generateKeyPairSync("ed25519");
const edImpostor = crypto.generateKeyPairSync("ed25519");
const JWKS = {
  keys: [
    { ...signing.publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" },
    { ...edSigning.publicKey.export({ format: "jwk" }), kid: "k2", alg: "EdDSA", use: "sig" },
  ],
};

// The platform gateway's signing key for service tokens, and one it does not hold.
const gateway = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const notGateway = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const GATEWAY_JWKS = {
  keys: [{ ...gateway.publicKey.export({ format: "jwk" }), kid: "gw1", alg: "ES256", use: "sig" }],
};

function mint(payload, { key = signing.privateKey, alg = "RS256", kid = "k1" } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = { iat: now, exp: now + 600, ...payload };
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  const head = `${b64url({ alg, typ: "JWT", kid })}.${b64url(body)}`;
  let sig = "";
  if (alg === "RS256") sig = crypto.sign("sha256", Buffer.from(head), key).toString("base64url");
  if (alg === "HS256") sig = crypto.createHmac("sha256", key).update(head).digest("base64url");
  if (alg === "EdDSA") sig = crypto.sign(null, Buffer.from(head), key).toString("base64url");
  if (alg === "ES256") sig = crypto.sign("sha256", Buffer.from(head), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${head}.${sig}`;
}

// ---------- provider cases ----------

function providers(base) {
  return {
    auth0: {
      auth: {
        provider: "auth0",
        jwt: { issuer: `${base}/`, audience: "https://api.apso.test", jwksUri: `${base}/.well-known/jwks.json` },
        claims: { workspaceId: "https://apso.test/org_id", roles: "https://apso.test/roles" },
      },
      claims: (org) => ({
        iss: `${base}/`,
        aud: ["https://api.apso.test", `${base}/userinfo`],
        sub: "auth0|6650a1",
        azp: "spa-client",
        scope: "openid profile email",
        "https://apso.test/org_id": org,
        "https://apso.test/roles": ["member"],
      }),
      wrongAudience: { aud: "https://other.example" },
    },
    clerk: {
      // Clerk session tokens: no aud, the active org nested under "o".
      auth: { provider: "clerk", jwt: { issuer: base, authorizedParties: ["http://localhost:3000"] } },
      unauthorizedParty: { azp: "https://evil.example" },
      claims: (org) => ({
        iss: base,
        sub: "user_2abc",
        azp: "http://localhost:3000",
        sid: "sess_1",
        v: 2,
        o: org === undefined ? undefined : { id: org, rol: "admin", slg: "acme" },
      }),
    },
    cognito: {
      // Cognito access token: client_id instead of aud, groups in cognito:groups.
      auth: {
        provider: "cognito",
        jwt: { issuer: `${base}/us-east-1_Test`, audience: "client123", jwksUri: `${base}/us-east-1_Test/.well-known/jwks.json` },
        claims: { workspaceId: "custom:org_id" },
      },
      claims: (org) => ({
        iss: `${base}/us-east-1_Test`,
        sub: "6f1c2d7e-0000-4000-8000-000000000001",
        client_id: "client123",
        token_use: "access",
        username: "ana",
        "cognito:groups": ["admins"],
        "custom:org_id": org,
      }),
      wrongAudience: { client_id: "someone-else" },
    },
    jwt: {
      // Supabase Auth shape through the generic provider.
      auth: {
        provider: "jwt",
        jwt: { issuer: `${base}/auth/v1`, audience: "authenticated", jwksUri: `${base}/auth/v1/.well-known/jwks.json` },
        claims: { workspaceId: "app_metadata.org_id", roles: "app_metadata.roles" },
      },
      claims: (org) => ({
        iss: `${base}/auth/v1`,
        aud: "authenticated",
        sub: "0b8f0a2e-0000-4000-8000-000000000002",
        email: "ana@apso.test",
        role: "authenticated",
        app_metadata: org === undefined ? {} : { org_id: org, roles: ["owner"] },
      }),
      wrongAudience: { aud: "anon" },
    },
    "better-auth-jwt": {
      // Better Auth's JWT plugin: EdDSA keys at /api/auth/jwks, iss and aud = BASE_URL.
      auth: {
        provider: "jwt",
        jwt: { issuer: `${base}/ba`, audience: `${base}/ba`, jwksUri: `${base}/ba/api/auth/jwks`, algorithms: ["EdDSA"] },
        claims: { workspaceId: "activeOrganizationId", roles: "role" },
      },
      signWith: { alg: "EdDSA", key: edSigning.privateKey, kid: "k2" },
      impostor: { alg: "EdDSA", key: edImpostor.privateKey, kid: "k2" },
      claims: (org) => ({
        iss: `${base}/ba`,
        aud: `${base}/ba`,
        sub: "usr_8f2k",
        email: "ana@apso.test",
        name: "Ana",
        role: "admin",
        activeOrganizationId: org,
      }),
      wrongAudience: { aud: "https://other.example" },
    },
  };
}

// ---------- project ----------

// One MCP address per audience (rule R29). Python and Go still serve /mcp
// alone, to a key or a user: apsoai/cli#232 moves them too.
const TWO_ADDRESSES = true;
const INTERNAL = TWO_ADDRESSES ? "/mcp/internal" : "/mcp";

/**
 * Scoped by a list of allowed values (rule R30, apsoai/cli#293): Visit and
 * VisitNote are scoped by organizationId and facilityId. The fixture the
 * TypeScript scaffold adds to main.ts (FACILITY_FIXTURE) sets
 * request.facilityId to the list in the x-test-facility-ids header, which is
 * where a scope resolver (apsoai/cli#272 part 2) would put it. Without the
 * header the facility value is the caller's tenant, as for any other scope
 * field. The schema-driven cases skip both entities: they cover one scope
 * field per entity.
 */
const LIST_SCOPED_FIELDS = [
  { name: "title", type: "text", nullable: true },
  { name: "organizationId", type: "integer" },
  { name: "facilityId", type: "text" },
];
const LIST_SCOPED = [
  // Visit.facilityId is its foreign key to Facility, so a Facility's visits
  // relation writes it ([293.21]).
  {
    name: "Facility",
    created_at: true,
    updated_at: true,
    primaryKeyType: "uuid",
    scopeBy: "organizationId",
    fields: [{ name: "name", type: "text" }, { name: "organizationId", type: "integer" }],
  },
  {
    name: "Visit",
    created_at: true,
    updated_at: true,
    scopeBy: ["organizationId", "facilityId"],
    scopeOptions: { bypassRoles: ["support"] },
    fields: LIST_SCOPED_FIELDS.filter((f) => f.name !== "facilityId"),
    indexes: [{ fields: ["organizationId", "facilityId"] }],
  },
  // Scoped through its Visit: a list for facilityId is refused there ([293.19]).
  {
    name: "VisitComment",
    created_at: true,
    updated_at: true,
    scopeBy: "visit.facilityId",
    fields: [{ name: "body", type: "text", nullable: true }],
  },
  {
    name: "VisitNote",
    created_at: true,
    updated_at: true,
    scopeBy: ["organizationId", "facilityId"],
    fields: LIST_SCOPED_FIELDS,
    indexes: [{ fields: ["organizationId", "facilityId"] }],
  },
];
const LIST_SCOPED_RELATIONSHIPS = [
  { from: "Facility", to: "Visit", type: "OneToMany" },
  { from: "Visit", to: "VisitNote", type: "OneToMany" },
  { from: "Visit", to: "VisitComment", type: "OneToMany" },
];
/**
 * A tenant table keyed by the organization ID of the sign-in (apsoai/cli#414):
 * a text id, scoped by that id, and a scoped entity linked to it. textTenant
 * checks it with text IDs, so the schema-driven cases (integer tenants) skip it.
 */
const TEXT_TENANT = [
  { name: "Clinic", created_at: true, updated_at: true, primaryKeyType: "text", scopeBy: "id", scopeOptions: { idIs: "tenant" }, fields: [{ name: "name", type: "text" }] },
  { name: "Patient", created_at: true, updated_at: true, scopeBy: "clinicId", fields: [{ name: "name", type: "text" }] },
];
/**
 * Entities scoped by an id (scopeOptions.idIs): Person by the caller's user ID,
 * Office by its tenant ID, and one entity scoped through each. idScope checks
 * them with a user ID and a tenant ID that both exist as rows. A TypeScript
 * create cannot choose a serial id, so there the client chooses a uuid.
 */
const [ID_1, ID_2] = language === "typescript" ? ["5f0c0a52-0000-4000-8000-000000009001", "5f0c0a52-0000-4000-8000-000000009002"] : ["9001", "9002"];
const ID_KEY = language === "typescript" ? { primaryKeyType: "uuid", primaryKeyDefault: null } : {};
const ID_SCOPED = [["Person", "user"], ["Office", "tenant"]].flatMap(([name, idIs]) => [
  { name, created_at: true, updated_at: true, ...ID_KEY, scopeBy: "id", scopeOptions: { idIs }, fields: [{ name: "name", type: "text" }] },
  { name: `${name}Note`, created_at: true, updated_at: true, scopeBy: `${name.toLowerCase()}.id`, scopeOptions: { idIs }, fields: [{ name: "name", type: "text" }] },
]);
const OWN_CASES = new Set([...LIST_SCOPED, ...ID_SCOPED, ...TEXT_TENANT].map((e) => e.name));

// Permissions need sign-in. MCP tools do not where the service has an internal address.
const entities = (auth) => {
  const full = Boolean(auth);
  const mcp = (ops) => (full || TWO_ADDRESSES ? { mcp: ops } : {});
  return [
    // Organizations are readable as MCP tools: an embed of their tenant-scoped relations is refused there as in REST.
    { name: "Organization", created_at: true, updated_at: true, ...mcp(["read"]), fields: [{ name: "name", type: "text" }] },
    // Projects are readable as MCP tools.
    { name: "Project", created_at: true, updated_at: true, scopeBy: "organizationId", ...mcp(["read"]), fields: [{ name: "title", type: "text" }] },
    // A tenant field that is not named workspaceId/organizationId (imported schemas).
    { name: "Note", created_at: true, updated_at: true, scopeBy: "orgId", fields: [{ name: "body", type: "text" }, { name: "orgId", type: "integer", nullable: true }] },
    // Scoped through its parent.
    { name: "Task", created_at: true, updated_at: true, scopeBy: "project.organizationId", fields: [{ name: "title", type: "text" }] },
    // Scoped through two parents: its task's project's tenant.
    { name: "Step", created_at: true, updated_at: true, scopeBy: "task.project.organizationId", fields: [{ name: "title", type: "text" }] },
    // A "support" role reads every tenant's tickets (scopeOptions.bypassRoles). Readable as MCP tools, for the
    // cases on a stored foreign key to another tenant's project.
    { name: "Ticket", created_at: true, updated_at: true, scopeBy: "organizationId", scopeOptions: { bypassRoles: ["support"] }, ...mcp(["read"]), fields: [{ name: "title", type: "text" }] },
    // Only owners read or delete invoices.
    {
      name: "Invoice",
      created_at: true,
      updated_at: true,
      ...(full ? { permissions: { read: ["owner"], delete: ["owner"] } } : {}),
      ...mcp(full && language === "typescript" ? { read: true, create: true, update: ["owner"], delete: true } : true),
      fields: [{ name: "total", type: "integer" }],
    },
    // A direct scopeBy field whose caller value is a list (R30): TypeScript only.
    ...(language === "typescript" ? LIST_SCOPED : []),
    ...TEXT_TENANT,
    ...ID_SCOPED,
    // Runtime grants: an owner gives a role a permission in its own tenant.
    ...(full
      ? [{
          name: "RolePermission",
          created_at: true,
          updated_at: true,
          scopeBy: "organizationId",
          permissions: { create: ["owner"], update: ["owner"], delete: ["owner"] },
          fields: [{ name: "role", type: "text" }, { name: "permission", type: "text" }],
        }]
      : []),
  ];
};
const relationships = (auth) => [
  ...(language === "typescript" ? LIST_SCOPED_RELATIONSHIPS : []),
  { from: "Clinic", to: "Patient", type: "OneToMany" },
  { from: "Person", to: "PersonNote", type: "OneToMany" },
  { from: "Office", to: "OfficeNote", type: "OneToMany" },
  { from: "Organization", to: "Project", type: "OneToMany" },
  { from: "Project", to: "Task", type: "OneToMany" },
  { from: "Task", to: "Step", type: "OneToMany" },
  { from: "Organization", to: "Ticket", type: "OneToMany" },
  // A foreign key between two tenant-scoped entities that is not the scope column.
  { from: "Project", to: "Ticket", type: "OneToMany", nullable: true },
  { from: "Organization", to: "Invoice", type: "OneToMany" },
  ...(auth ? [{ from: "Organization", to: "RolePermission", type: "OneToMany" }] : []),
];

// Go routes are kebab-case (/api/role-permissions).
const route = (plural) =>
  language === "typescript"
    ? `/${plural}`
    : `/api/${(language === "go" ? plural.replace(/(?<=[a-z])(?=[A-Z])/g, "-") : plural).toLowerCase()}`;
const ORGS = route("Organizations");
const PROJECTS = route("Projects");
const rows = (json) => (Array.isArray(json) ? json : json?.data ?? json?.items ?? []);

/**
 * Test fixture for rule R30, written into the scaffolded project only: it sets
 * request.facilityId to the JSON list in the x-test-facility-ids header before
 * any guard runs, and leaves it unset without the header, so [] is a real empty list.
 */
const FACILITY_FIXTURE = `  app.use((req: any, _res: any, next: () => void) => {
    const ids = req.headers['x-test-facility-ids'];
    if (typeof ids === 'string') req.facilityId = JSON.parse(ids);
    next();
  });
`;

function scaffold(dir) {
  // Offline: `apso init` registers a service and needs a login (apsoai/cli#261).
  sh(process.execPath, [NEW_TEST_PROJECT, "--name", "authapp", "--language", language], { cwd: dir });
  const project = path.join(dir, "authapp");
  if (language === "typescript") {
    const mainPath = path.join(project, "src", "main.ts");
    const main = fs.readFileSync(mainPath, "utf8");
    const configure = "  await configureNestApp(app);";
    if (!main.includes(configure)) throw new Error("main.ts: configureNestApp not found");
    fs.writeFileSync(mainPath, main.replace(configure, () => FACILITY_FIXTURE + configure));
    // Register the hand-written controller that generate() writes for each leg.
    const modulePath = path.join(project, "src", "app.module.rest.ts");
    const mod = fs.readFileSync(modulePath, "utf8");
    if (!mod.includes("controllers: [HealthCheckController]")) throw new Error("app.module.rest.ts: controllers list not found");
    fs.writeFileSync(
      modulePath,
      "import { InvoiceActionsController } from './controllers/invoice-actions.controller';\n" +
        "import { REPORT_CONTROLLERS, REPORT_SERVICES } from './extensions/reports.controller';\n" +
        mod.replace("controllers: [HealthCheckController]", "controllers: [HealthCheckController, InvoiceActionsController, ...REPORT_CONTROLLERS], providers: REPORT_SERVICES")
    );
  }
  if (language === "python") {
    // Include the hand-written router that generate() writes for each leg, before the generated one.
    const mainPath = path.join(project, "app", "main.py");
    const main = fs.readFileSync(mainPath, "utf8");
    const include = "from app.autogen import autogen_router  # noqa: E402\n";
    if (!main.includes(include)) throw new Error("app/main.py: the autogen_router import was not found");
    fs.writeFileSync(
      mainPath,
      main.replace(include, "from app.extensions.scoped_routes import router as scoped_routes_router  # noqa: E402\n\napp.include_router(scoped_routes_router)\n" + include)
    );
  }
  return project;
}

/**
 * A hand-written route that names its own permission and is an MCP tool. The
 * permission decorator is generated only when an entity has permissions, so a
 * leg without them gets an empty controller.
 */
const INVOICE_ACTIONS = `import { Controller, Param, Post } from '@nestjs/common';
import { McpTool } from '@apso/mcp';
import { Permission } from '../autogen/guards';

@Controller('Invoices')
export class InvoiceActionsController {
  @Post(':id/approve')
  @Permission('invoice:approve', 'owner')
  @McpTool({ name: 'approve_invoice', description: 'Approve one Invoice by id.' })
  approve(@Param('id') id: string) {
    return { id: Number(id), approved: true };
  }
}
`;
const NO_INVOICE_ACTIONS = `import { Controller } from '@nestjs/common';

@Controller('invoice-actions')
export class InvoiceActionsController {}
`;

/**
 * Hand-written controllers in src/extensions (apsoai/cli#312). @Scoped names
 * the entity a custom route serves, so the scope guard checks it the way it
 * checks that entity's generated routes. reports/raw-projects has no
 * decorator and is checked as before: not at all, its path names no entity.
 */
const REPORTS = `import { Body, Controller, Delete, ForbiddenException, Get, Injectable, NotFoundException, OnModuleInit, Param, ParseIntPipe, Patch, Post } from '@nestjs/common';
import { DataSource, FindOptionsWhere } from 'typeorm';
import { ProjectScopedRepository, Scoped, ScopeWhere } from '../autogen/guards';

@Controller('reports/projects')
@Scoped('Project')
export class ReportProjectsController {
  constructor(private dataSource: DataSource) {}
  private get repo() { return this.dataSource.getRepository('Project'); }

  @Get()
  list(@ScopeWhere() where: FindOptionsWhere<any>) { return this.repo.find({ where }); }

  @Get('by-key/:projectId')
  byKey(@Param('projectId') projectId: string) {
    // Never reached: the guard refuses a route that does not name the key.
    throw new Error('handler called for ' + projectId);
  }

  @Get(':projectId/summary')
  @Scoped('Project', { key: { projectId: 'id' } })
  async summary(@ScopeWhere() where: FindOptionsWhere<any>, @Param('projectId') projectId: string) {
    const row: any = await this.repo.findOne({ where: { ...where, id: Number(projectId) } });
    return { id: row?.id, title: row?.title };
  }

  @Get(':id')
  one(@ScopeWhere() where: FindOptionsWhere<any>, @Param('id') id: string) { return this.repo.findOne({ where: { ...where, id: Number(id) } }); }

  @Post()
  async create(@Body() body: any) {
    const result = await this.repo.insert(body);
    return { id: result.identifiers[0].id };
  }

  @Post(':id/archive')
  archive(@Param('id') id: string) { return { id: Number(id), archived: true }; }

  @Patch(':id')
  async update(@ScopeWhere() where: FindOptionsWhere<any>, @Param('id') id: string, @Body() body: any) {
    await this.repo.update({ ...where, id: Number(id) }, body);
    return this.repo.findOne({ where: { ...where, id: Number(id) } });
  }

  @Delete(':id')
  async remove(@ScopeWhere() where: FindOptionsWhere<any>, @Param('id') id: string) {
    await this.repo.delete({ ...where, id: Number(id) });
    return { id: Number(id) };
  }
}

@Controller('reports/tickets')
@Scoped('Project')
export class ReportTicketsController {
  constructor(private dataSource: DataSource) {}
  private get repo() { return this.dataSource.getRepository('Ticket'); }

  @Get()
  @Scoped('Ticket')
  list(@ScopeWhere() where: FindOptionsWhere<any>) { return this.repo.find({ where }); }

  @Get(':id')
  @Scoped('Ticket')
  one(@ScopeWhere() where: FindOptionsWhere<any>, @Param('id') id: string) { return this.repo.findOne({ where: { ...where, id: Number(id) } }); }

  @Post()
  @Scoped('Ticket')
  async create(@Body() body: any) {
    const result = await this.repo.insert(body);
    return { id: result.identifiers[0].id };
  }
}

@Controller('reports/tasks')
@Scoped('Task')
export class ReportTasksController {
  constructor(private dataSource: DataSource) {}

  @Get()
  list(@ScopeWhere() where: FindOptionsWhere<any>) { return this.dataSource.getRepository('Task').find({ where }); }
}

@Controller('reports/raw-projects')
export class ReportRawProjectsController {
  constructor(private dataSource: DataSource) {}
  private get repo() { return this.dataSource.getRepository('Project'); }

  @Get()
  list(@ScopeWhere() where: FindOptionsWhere<any>) { return this.repo.find({ where }); }

  @Get(':id')
  one(@Param('id') id: string) { return this.repo.findOne({ where: { id: Number(id) } }); }
}

@Injectable()
export class ScopedReportsService implements OnModuleInit {
  backgroundReadRefused = false;

  constructor(private readonly projects: ProjectScopedRepository) {}

  async onModuleInit() {
    try {
      await this.projects.find();
    } catch (error) {
      if (!(error instanceof ForbiddenException)) throw error;
      this.backgroundReadRefused = true;
    }
  }

  list() { return this.projects.find(); }

  async rename(id: number, title: string) {
    await this.projects.update({ id }, { title });
    const project = await this.projects.findOne({ where: { id } });
    if (!project) throw new NotFoundException('Project not found');
    return project;
  }
}

@Controller('reports/scoped-repository')
export class ScopedReportsController {
  constructor(private readonly reports: ScopedReportsService) {}

  @Get()
  list() { return this.reports.list(); }

  @Patch(':id')
  rename(@Param('id', ParseIntPipe) id: number, @Body('title') title: string) {
    return this.reports.rename(id, title);
  }

  @Get('background')
  background() { return { refused: this.reports.backgroundReadRefused }; }
}

export const REPORT_CONTROLLERS = [ReportProjectsController, ReportTicketsController, ReportTasksController, ReportRawProjectsController, ScopedReportsController];
export const REPORT_SERVICES = [ScopedReportsService];
`;
// The reports need generated tenant-scoped providers.
const NO_REPORTS = `export const REPORT_CONTROLLERS = [];
export const REPORT_SERVICES = [];
`;

/**
 * Hand-written FastAPI routes on a router of their own (apsoai/cli#314): the
 * scoped() dependency on the routes that name a row in the path, ScopedQuery
 * on the others. Neither handler repeats the tenant check, so removing it from
 * auth.py fails a case. A leg whose schema has no tenant-scoped Project and
 * Task gets an empty router: scoped() refuses an entity with no scopeBy.
 */
const SCOPED_ROUTES = `"""Hand-written routes for the auth smoke: tenant scope through scoped() and ScopedQuery."""
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import inspect

from app.autogen.auth import AuthContext, ScopedQuery, require_auth, scoped
from app.database import get_db

router = APIRouter(prefix="/api/custom")


def row(item: Any) -> dict:
    return {a.key: getattr(item, a.key) for a in inspect(item).mapper.column_attrs}


def helper(entity: str):
    async def dependency(auth: AuthContext = Depends(require_auth), db: Any = Depends(get_db)) -> ScopedQuery:
        return ScopedQuery(db, auth, entity)

    return dependency


@router.get("/projects/count")
async def count_projects(q: ScopedQuery = Depends(helper("Project"))):
    return {"count": await q.count()}


@router.get("/projects/scoped-ping")
async def scoped_ping(q: ScopedQuery = Depends(scoped("Project"))):
    # No row in the path and no query here: only scoped() can refuse the caller.
    return {"ok": True}


@router.get("/projects/by-id/{project_id}")
async def read_project_by_id(project_id: int, q: ScopedQuery = Depends(helper("Project"))):
    item = await q.get(project_id)
    if item is None:
        raise HTTPException(status_code=404, detail="Project not found")
    return row(item)


@router.get("/projects/{id}")
async def read_project(id: int, q: ScopedQuery = Depends(scoped("Project"))):
    item = await q.get(id)
    if item is None:
        raise HTTPException(status_code=404, detail="Project not found")
    return row(item)


@router.get("/projects")
async def list_projects(q: ScopedQuery = Depends(helper("Project"))):
    return [row(item) for item in await q.all()]


@router.post("/projects", status_code=201)
async def create_project(body: dict, q: ScopedQuery = Depends(helper("Project"))):
    item = row(await q.add(body))
    await q.db.commit()
    return item


@router.patch("/projects/{id}")
async def update_project(id: int, body: dict, q: ScopedQuery = Depends(helper("Project"))):
    item = await q.update(id, body)
    if item is None:
        raise HTTPException(status_code=404, detail="Project not found")
    out = row(item)
    await q.db.commit()
    return out


@router.delete("/projects/{id}")
async def delete_project(id: int, q: ScopedQuery = Depends(helper("Project"))):
    if not await q.delete(id):
        raise HTTPException(status_code=404, detail="Project not found")
    await q.db.commit()
    return {"deleted": True}


@router.get("/tasks")
async def list_tasks(q: ScopedQuery = Depends(helper("Task"))):
    return [row(item) for item in await q.all()]


@router.post("/tasks", status_code=201)
async def create_task(body: dict, q: ScopedQuery = Depends(helper("Task"))):
    item = row(await q.add(body))
    await q.db.commit()
    return item


@router.patch("/tasks/{id}")
async def update_task(id: int, body: dict, q: ScopedQuery = Depends(helper("Task"))):
    item = await q.update(id, body)
    if item is None:
        raise HTTPException(status_code=404, detail="Task not found")
    out = row(item)
    await q.db.commit()
    return out


@router.get("/jobs/project-count")
async def project_count(auth: AuthContext = Depends(require_auth), db: Any = Depends(get_db)):
    if not auth.service_id:
        raise HTTPException(status_code=403, detail="This route is for service callers only")
    return {"count": await ScopedQuery(db, None, "Project").unscoped().count()}
`;
const NO_SCOPED_ROUTES = `from fastapi import APIRouter

router = APIRouter()
`;
const GO_SCOPED_FIXTURE = "cmd/scoped_reports.go";
const GO_SCOPED_HOOK = "\n\tregisterScopedReports(api, db)";

/** Take the development key and the local flag out of .env: the cases set the key source themselves. */
function removeApsoEnv(project) {
  const envPath = path.join(project, ".env");
  fs.writeFileSync(envPath, fs.readFileSync(envPath, "utf8").replace(/^APSO_.*\n/gm, ""));
}

/** What the last apso generate printed. */
let lastGenerateOutput = "";

function generateArgs(project, fresh) {
  const adopt = fresh && !fs.existsSync(path.join(project, ".apso", "autogen.lock"));
  return ["generate", "--language", language, ...(adopt ? ["--adopt"] : [])];
}

function generate(project, auth, schema = { entities: entities(auth), relationships: relationships(auth) }, fresh) {
  const rcPath = path.join(project, ".apsorc");
  // Keep the template settings only: a setting of one leg must not reach the next leg (apsoai/cli#505).
  const { rootFolder, autogenFolder, language: templateLanguage } = JSON.parse(fs.readFileSync(rcPath, "utf8"));
  // A leg's schema may set apiType (the Python and Go GraphQL legs); every other leg is REST.
  const rc = { rootFolder, autogenFolder, language: templateLanguage, version: 2, apiType: "rest", ...schema, auth };
  fs.writeFileSync(rcPath, JSON.stringify(rc, null, 2));
  if (language === "typescript") {
    const guarded = schema.entities.some((e) => e.name === "Invoice" && e.permissions && e.mcp);
    fs.writeFileSync(path.join(project, "src", "controllers", "invoice-actions.controller.ts"), guarded ? INVOICE_ACTIONS : NO_INVOICE_ACTIONS);
    // The @Scoped fixture needs sign-in and the scoped Project, Task and Ticket.
    const reports = Boolean(auth) && ["Project", "Task", "Ticket"].every((n) => schema.entities.some((e) => e.name === n && e.scopeBy));
    fs.mkdirSync(path.join(project, "src", "extensions"), { recursive: true });
    fs.writeFileSync(path.join(project, "src", "extensions", "reports.controller.ts"), reports ? REPORTS : NO_REPORTS);
  }
  if (language === "go") {
    // Clear the preceding leg's extensions before the CLI compile check.
    fs.rmSync(path.join(project, GO_SCOPED_FIXTURE), { force: true });
    const entry = path.join(project, "cmd", "main.go");
    fs.writeFileSync(entry, fs.readFileSync(entry, "utf8").replace(GO_SCOPED_HOOK, ""));
  }
  lastGenerateOutput = sh(CLI, generateArgs(project, fresh), { cwd: project });
  if (language === "typescript") {
    // APSO_*_TARBALL test unreleased builds of the libraries (npm pack output).
    // Each is also an override, so a copy another package depends on is the same build.
    const tarballs = Object.entries(TARBALLS).filter(([, env]) => process.env[env]);
    const pkgPath = path.join(project, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    if (tarballs.some(([name, env]) => pkg.dependencies[name] !== `file:${path.resolve(process.env[env])}`)) {
      pkg.overrides = { ...pkg.overrides };
      for (const [name, env] of tarballs) {
        const spec = `file:${path.resolve(process.env[env])}`;
        pkg.dependencies[name] = spec;
        pkg.overrides[name] = spec;
      }
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
      // The template's lockfile pins the published builds of these packages.
      const lockPath = path.join(project, "package-lock.json");
      if (fs.existsSync(lockPath)) {
        const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        for (const key of Object.keys(lock.packages ?? {})) if (key.includes("node_modules/@apso/")) delete lock.packages[key];
        fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2));
      }
      fs.rmSync(path.join(project, "node_modules", "@apso"), { recursive: true, force: true });
    }
    sh("npm", ["install", "--no-audit", "--no-fund"], { cwd: project });
    compileService(project);
  } else if (language === "go") {
    if (auth && ["Project", "Task", "Ticket", "RolePermission"].every((n) => schema.entities.some((e) => e.name === n && e.scopeBy))) {
      fs.copyFileSync(new URL("./fixtures/go-scoped-extensions.go", import.meta.url), path.join(project, GO_SCOPED_FIXTURE));
      const entry = path.join(project, "cmd", "main.go");
      const main = fs.readFileSync(entry, "utf8");
      const register = "routes.RegisterAllRoutes(api, db)";
      if (!main.includes(register)) throw new Error("Go smoke project has no API route registration");
      fs.writeFileSync(entry, main.replace(register, register + GO_SCOPED_HOOK));
    }
    sh("go", ["mod", "tidy"], { cwd: project });
    const swag = path.join(sh("go", ["env", "GOPATH"]).trim(), "bin", "swag");
    if (!fs.existsSync(swag)) sh("go", ["install", "github.com/swaggo/swag/cmd/swag@latest"]);
    sh(swag, ["init", "-g", "cmd/main.go", "-o", "docs"], { cwd: project });
    sh("go", ["build", "-o", "bin/server", "./cmd"], { cwd: project });
  } else {
    const scopedRoutes = Boolean(auth) && ["Project", "Task"].every((name) => schema.entities.some((e) => e.name === name && e.scopeBy));
    fs.writeFileSync(path.join(project, "app", "extensions", "scoped_routes.py"), scopedRoutes ? SCOPED_ROUTES : NO_SCOPED_ROUTES);
    const py = path.join(project, ".venv", "bin", "python");
    if (!fs.existsSync(py)) sh(PYTHON, ["-m", "venv", ".venv"], { cwd: project });
    sh(py, ["-m", "pip", "install", "--quiet", "-e", "."], { cwd: project });
  }
}

/** Compile the source of the project. Python has no compile step. */
function compileService(project) {
  if (language === "typescript") sh("npm", ["run", "build"], { cwd: project });
  if (language === "go") sh("go", ["build", "-o", "bin/server", "./cmd"], { cwd: project });
}

/** Start the service with `extra` as its only APSO_* settings. */
async function start(project, db, extra = {}, entry = "dist/main") {
  const port = await freePort();
  const u = new URL(`${PG}/${db}`);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("APSO_") && k !== "AWS_LAMBDA_FUNCTION_NAME")
  );
  let cmd;
  let args;
  if (language === "typescript") {
    Object.assign(env, {
      DATABASE_TYPE: "postgres",
      DATABASE_HOST: u.hostname,
      DATABASE_PORT: u.port || "5432",
      DATABASE_USERNAME: decodeURIComponent(u.username),
      DATABASE_PASSWORD: decodeURIComponent(u.password),
      DATABASE_NAME: db,
      DATABASE_SCHEMA: "public",
      DATABASE_SYNC: "true",
      DATABASE_LOGGING: "false",
      APP_PORT: String(port),
      // The public URL of the MCP endpoint; tokens issued for it are accepted.
      MCP_RESOURCE_URL: `http://127.0.0.1:${port}/mcp`,
    });
    [cmd, args] = [process.execPath, [entry]];
  } else if (language === "go") {
    Object.assign(env, { DATABASE_URL: `${PG}/${db}?sslmode=disable`, DATABASE_SYNC: "true", PORT: String(port), GIN_MODE: "release", MCP_RESOURCE_URL: `http://127.0.0.1:${port}/mcp` });
    [cmd, args] = [path.join(project, "bin", "server"), []];
  } else {
    Object.assign(env, { DATABASE_URL: `${PG.replace(/^postgres(ql)?:/, "postgresql+asyncpg:")}/${db}`, DATABASE_SYNC: "true", PORT: String(port), MCP_RESOURCE_URL: `http://127.0.0.1:${port}/mcp` });
    [cmd, args] = [path.join(project, ".venv", "bin", "python"), ["-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", String(port)]];
  }
  const child = spawn(cmd, args, { cwd: project, env: { ...env, ...extra } });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i += 1) {
    if ((await call("GET", `${base}/health`)).status === 200) return { base, child, log: () => log };
    if (child.exitCode !== null) break;
    await sleep(500);
  }
  child.kill();
  throw new Error(`service did not start:\n${log.slice(-3000)}`);
}

// ---------- checks ----------

// Every case label starts with the rule it proves, "[R6] ...". The record
// behind checker() reports per rule and fails the run for a rule with no case.
const report = access.createReport(language);
// Answers that are not leaks but are still wrong (a 500 for a query the service should refuse).
const warnings = new Set();
const checker = (name) => report.checker(name);

/** CRUD with valid credentials, plus tenant isolation where scopeBy is enforced. */
async function crudAndScope(base, t, auth, auth2, noTenant, support) {
  const org1 = await call("POST", base + ORGS, { headers: auth(undefined), body: { name: "Acme" } });
  const org2 = await call("POST", base + ORGS, { headers: auth(undefined), body: { name: "Beta" } });
  if (!t.expect("[R2] create organization", org1, 200, 201) || !t.expect("[R2] create second organization", org2, 200, 201)) return;
  const [id1, id2] = [org1.json.id, org2.json.id];
  const as1 = auth(String(id1));
  const as2 = auth2 ? auth2(String(id2)) : undefined;

  t.expect("[R2] list organizations", await call("GET", base + ORGS, { headers: as1 }), 200);
  // scopeBy forces the caller's tenant whatever the body says.
  const created = await call("POST", base + PROJECTS, {
    headers: as1,
    body: { title: "Roadmap", organizationId: id2 },
  });
  if (!t.expect("[R8] create project", created, 200, 201)) return;
  const pid = created.json.id;
  const read = await call("GET", `${base}${PROJECTS}/${pid}`, { headers: as1 });
  t.expect("[R6] read project", read, 200);

  if (as2) {
    t.assert("[R8] create body cannot pick another tenant", String(read.json?.organizationId) === String(id1), `organizationId=${read.json?.organizationId}`);
    // cli#454: the service sets the tenant, so a signed-in caller need not send it.
    const unsent = await call("POST", base + PROJECTS, { headers: as1, body: { title: "No tenant sent" } });
    if (t.expect("[R8] create without the scope field", unsent, 200, 201))
      t.assert("[R8] it is stored in the caller's tenant", String(unsent.json?.organizationId) === String(id1), `organizationId=${unsent.json?.organizationId}`);
    t.expect("[R6] other tenant cannot read the project", await call("GET", `${base}${PROJECTS}/${pid}`, { headers: as2 }), 403, 404);
    const theirs = await call("GET", base + PROJECTS, { headers: as2 });
    t.expect("[R6] other tenant lists projects", theirs, 200);
    t.assert("[R6] other tenant's list excludes the project", !rows(theirs.json).some((p) => p.id === pid));
    const mine = await call("GET", base + PROJECTS, { headers: as1 });
    t.assert("[R6] own list includes the project", rows(mine.json).some((p) => p.id === pid));
    t.expect("[R6] other tenant cannot update the project", await call("PATCH", `${base}${PROJECTS}/${pid}`, { headers: as2, body: { title: "Taken" } }), 403, 404);
    t.expect("[R6] other tenant cannot delete the project", await call("DELETE", `${base}${PROJECTS}/${pid}`, { headers: as2 }), 403, 404);
    const moved = await call("PATCH", `${base}${PROJECTS}/${pid}`, { headers: as1, body: { title: "Roadmap 2", organizationId: id2 } });
    t.expect("[R8] owner updates the project", moved, 200);
    const after = await call("GET", `${base}${PROJECTS}/${pid}`, { headers: as1 });
    t.assert("[R8] update cannot move the project to another tenant", after.status === 200 && String(after.json?.organizationId) === String(id1) && after.json?.title === "Roadmap 2", `${after.status} ${after.text.slice(0, 200)}`);
    if (noTenant) t.expect("[R9,R27] caller with no tenant cannot list scoped rows", await call("GET", base + PROJECTS, { headers: noTenant }), 403);
    // scopeBy "orgId" takes the caller's tenant too.
    const NOTES = route("Notes");
    const note = await call("POST", base + NOTES, { headers: as1, body: { body: "hi", orgId: id2 } });
    if (t.expect("[R8] create note (scopeBy orgId)", note, 200, 201)) {
      t.assert("[R8] note stores the caller's tenant", String(note.json?.orgId) === String(id1), `orgId=${note.json?.orgId}`);
      t.expect("[R6] other tenant cannot read the note", await call("GET", `${base}${NOTES}/${note.json.id}`, { headers: as2 }), 403, 404);
      const theirNotes = await call("GET", base + NOTES, { headers: as2 });
      t.assert("[R6] other tenant's notes exclude it", theirNotes.status === 200 && !rows(theirNotes.json).some((n) => n.id === note.json.id), `${theirNotes.status}`);
    }
    await nestedScope(base, t, as1, as2, pid);
    if (support) await bypassScope(base, t, as1, as2, support(String(id2)));
  }
  t.expect("[R6] delete project", await call("DELETE", `${base}${PROJECTS}/${pid}`, { headers: as1 }), 200, 204);
}

/**
 * A tenant table whose id is the organization ID of the sign-in, which is text
 * (apsoai/cli#414). Both callers are the same user (one sub), so a scope that
 * reads the user instead of the tenant fails here.
 */
async function textTenant(base, t, as1, as2, noTenant, service) {
  const CLINICS = base + route("Clinics");
  const PATIENTS = base + route("Patients");
  const [id1, id2] = ["org_2NNEqL2nrIRd", "org_9ybsU1dN2dKf"];
  const shown = (res) => `${res.status} ${res.text.slice(0, 200)}`;
  const ids = (res) => JSON.stringify(rows(res.json).map((r) => r.id));

  const mine = await call("POST", CLINICS, { headers: as1, body: { name: "North", id: id2 } });
  t.assert("[R8] a create of the tenant table takes its id from the caller, not the body", mine.status === 201 && mine.json?.id === id1, shown(mine));
  const theirs = await call("POST", CLINICS, { headers: as2, body: { name: "South" } });
  t.assert("[R8] a create of the tenant table needs no id in the body", theirs.status === 201 && theirs.json?.id === id2, shown(theirs));
  t.expect("[R8] a second row for the same tenant is refused", await call("POST", CLINICS, { headers: as1, body: { name: "Again" } }), 409);
  // A create never replaces a row, for a service caller too (apsoai/cli#417).
  // TypeScript joins when the project gets the @apso/crud-typeorm release with
  // apsoai/apso-packages#184; up to 1.5.3 it answers 201 and replaces the row.
  if (service && language !== "typescript") {
    const again = { id: id2, name: "Replaced" };
    t.expect("[R8] a key caller cannot create a row whose id exists", await call("POST", CLINICS, { headers: service, body: again }), 409);
    if (language === "python") t.expect("[R8] a key caller cannot do it in bulk", await call("POST", `${CLINICS}/bulk`, { headers: service, body: [{ id: "org_new", name: "New" }, again] }), 409);
    const all = await call("GET", CLINICS, { headers: service });
    const names = rows(all.json).map((r) => r.name).sort();
    t.assert("[R8] a refused create changes and adds no row", all.status === 200 && JSON.stringify(names) === '["North","South"]', shown(all));
  }
  const list = await call("GET", CLINICS, { headers: as1 });
  t.assert("[R6] the tenant table lists only the caller's row", list.status === 200 && ids(list) === JSON.stringify([id1]), shown(list));
  t.expect("[R6] the caller reads its tenant row by a text id", await call("GET", `${CLINICS}/${id1}`, { headers: as1 }), 200);
  t.expect("[R6] the caller updates its tenant row", await call("PATCH", `${CLINICS}/${id1}`, { headers: as1, body: { name: "North 2" } }), 200);
  t.expect("[R6] another tenant's row cannot be read", await call("GET", `${CLINICS}/${id2}`, { headers: as1 }), 403, 404);
  t.expect("[R6] another tenant's row cannot be updated", await call("PATCH", `${CLINICS}/${id2}`, { headers: as1, body: { name: "Taken" } }), 403, 404);
  t.expect("[R6] another tenant's row cannot be deleted", await call("DELETE", `${CLINICS}/${id2}`, { headers: as1 }), 403, 404);
  const kept = await call("GET", `${CLINICS}/${id2}`, { headers: as2 });
  t.assert("[R6] the other tenant's row did not change", kept.status === 200 && kept.json?.name === "South", shown(kept));
  t.expect("[R9] a caller with no tenant cannot list the tenant table", await call("GET", CLINICS, { headers: noTenant }), 403);

  const patient = await call("POST", PATIENTS, { headers: as1, body: { name: "Ana", clinicId: id2 } });
  t.assert("[R8] a create through a text link stores the caller's tenant", patient.status === 201 && patient.json?.clinicId === id1, shown(patient));
  const one = `${PATIENTS}/${patient.json?.id}`;
  const patients = await call("GET", PATIENTS, { headers: as1 });
  t.assert("[R6] a list through a text link returns the caller's rows", patients.status === 200 && ids(patients) === JSON.stringify([patient.json?.id]), shown(patients));
  const none = await call("GET", PATIENTS, { headers: as2 });
  t.assert("[R6] a list through a text link hides them from another tenant", none.status === 200 && ids(none) === "[]", shown(none));
  t.expect("[R6] another tenant cannot read a row through a text link", await call("GET", one, { headers: as2 }), 403, 404);
  t.expect("[R6] the caller reads a row through a text link", await call("GET", one, { headers: as1 }), 200);
  const moved = await call("PATCH", one, { headers: as1, body: { name: "Ana 2", clinicId: id2 } });
  t.assert("[R8] an update cannot move a row to another text tenant", moved.status === 200 && moved.json?.name === "Ana 2" && moved.json?.clinicId === id1, shown(moved));
  // TypeScript joins when the project gets the @apso/crud-typeorm release that
  // answers this way; 1.5.3 answers 422 with the database's text.
  if (service && language !== "typescript") {
    // A link to a row that does not exist: its own code, and no database text.
    const missing = (label, res) =>
      t.assert(`[R8] ${label} that links to a missing row answers 422 and names the entity`, res.status === 422 && res.text.includes("PARENT_NOT_FOUND") && res.text.includes("The Clinic of this row does not exist. Create it first."), shown(res));
    const orphan = { name: "Bo", clinicId: "org_none" };
    missing("a create", await call("POST", PATIENTS, { headers: service, body: orphan }));
    missing("an update", await call(language === "go" ? "PUT" : "PATCH", one, { headers: service, body: orphan }));
    if (language !== "go") missing("a bulk create", await call("POST", `${PATIENTS}/bulk`, { headers: service, body: [orphan] }));
  }
  t.expect("[R6] the caller deletes a row through a text link", await call("DELETE", one, { headers: as1 }), 200, 204);
  t.expect("[R6] the caller deletes its tenant row", await call("DELETE", `${CLINICS}/${id1}`, { headers: as1 }), 200, 204);
}

/**
 * A scope on an id (scopeOptions.idIs). The first caller is user ID_1 of
 * tenant ID_2 and the second is user ID_2 of tenant ID_1, so each ID exists as
 * a row in every table and only the right one may match.
 */
async function idScope(base, t, as1, as2, noTenant) {
  const shown = (res) => `${res.status} ${res.text.slice(0, 200)}`;
  const listed = (res) => JSON.stringify(rows(res.json).map((r) => String(r.id)));
  for (const [table, note, fk, own, other] of [["People", "PersonNotes", "personId", ID_1, ID_2], ["Offices", "OfficeNotes", "officeId", ID_2, ID_1]]) {
    const TABLE = base + route(table);
    const NOTES = base + route(note);
    const key = (id) => (language === "typescript" ? id : Number(id));
    // A uuid the client chooses is a required field of the create DTO; the server replaces it.
    const sent = language === "typescript" ? { id: other } : {};
    const mine = await call("POST", TABLE, { headers: as1, body: { name: "mine", id: key(other) } });
    t.assert(`[R8] ${table}: a create takes the id from the caller, not the body`, mine.status === 201 && String(mine.json?.id) === own, shown(mine));
    const theirs = await call("POST", TABLE, { headers: as2, body: { name: "theirs", ...sent } });
    t.assert(`[R8] ${table}: the other caller gets the other id`, theirs.status === 201 && String(theirs.json?.id) === other, shown(theirs));
    t.expect(`[R8] ${table}: a second create for the same id is refused`, await call("POST", TABLE, { headers: as1, body: { name: "again", ...sent } }), 409);
    const myNote = await call("POST", NOTES, { headers: as1, body: { name: "mine", [fk]: key(own) } });
    t.assert(`[R8] ${note}: a create under the caller's row is accepted`, myNote.status === 201, shown(myNote));
    const theirNote = await call("POST", NOTES, { headers: as2, body: { name: "theirs", [fk]: key(other) } });
    t.assert(`[R8] ${note}: a create under the other caller's own row is accepted`, theirNote.status === 201, shown(theirNote));
    t.expect(`[R8] ${note}: a create under a row of another caller is refused`, await call("POST", NOTES, { headers: as1, body: { name: "x", [fk]: key(other) } }), 403);

    for (const [what, url, my, their] of [[table, TABLE, own, other], [note, NOTES, myNote.json?.id, theirNote.json?.id]]) {
      const list = await call("GET", url, { headers: as1 });
      t.assert(`[R6] ${what}: a list has only the caller's row`, list.status === 200 && listed(list) === JSON.stringify([String(my)]), shown(list));
      t.expect(`[R6] ${what}: the caller reads its row`, await call("GET", `${url}/${my}`, { headers: as1 }), 200);
      t.expect(`[R6] ${what}: the caller updates its row`, await call("PATCH", `${url}/${my}`, { headers: as1, body: { name: "mine 2" } }), 200);
      t.expect(`[R6] ${what}: the other row cannot be read`, await call("GET", `${url}/${their}`, { headers: as1 }), 403, 404);
      t.expect(`[R6] ${what}: the other row cannot be updated`, await call("PATCH", `${url}/${their}`, { headers: as1, body: { name: "changed" } }), 403, 404);
      t.expect(`[R6] ${what}: the other row cannot be deleted`, await call("DELETE", `${url}/${their}`, { headers: as1 }), 403, 404);
      const kept = await call("GET", `${url}/${their}`, { headers: as2 });
      t.assert(`[R6] ${what}: the other row did not change`, kept.status === 200 && kept.json?.name === "theirs", shown(kept));
    }
    if (table === "Offices") t.expect("[R9] Offices: a caller with no tenant is refused", await call("GET", TABLE, { headers: noTenant }), 403);
    t.expect(`[R6] ${note}: the caller deletes its row`, await call("DELETE", `${NOTES}/${myNote.json?.id}`, { headers: as1 }), 200, 204);
    t.expect(`[R6] ${note}: the other caller deletes the other row`, await call("DELETE", `${NOTES}/${theirNote.json?.id}`, { headers: as2 }), 200, 204);
    t.expect(`[R6] ${table}: the caller deletes its row`, await call("DELETE", `${TABLE}/${own}`, { headers: as1 }), 200, 204);
    t.expect(`[R6] ${table}: the other caller deletes the other row`, await call("DELETE", `${TABLE}/${other}`, { headers: as2 }), 200, 204);
  }
}

/** scopeOptions.bypassRoles: a support caller sees other tenants' tickets; a member does not. */
async function bypassScope(base, t, as1, as2, asSupport) {
  const TICKETS = route("Tickets");
  const ticket = await call("POST", base + TICKETS, { headers: as1, body: { title: "Login broken" } });
  if (!t.expect("[R10] create ticket", ticket, 200, 201)) return;
  const tid = ticket.json.id;
  const member = await call("GET", base + TICKETS, { headers: as2 });
  t.assert("[R6] member of another tenant does not list the ticket", member.status === 200 && !rows(member.json).some((x) => x.id === tid), `${member.status} ${member.text.slice(0, 200)}`);
  const support = await call("GET", base + TICKETS, { headers: asSupport });
  t.assert("[R10] support role lists another tenant's ticket", support.status === 200 && rows(support.json).some((x) => x.id === tid), `${support.status} ${support.text.slice(0, 200)}`);
  t.expect("[R10] support role reads another tenant's ticket", await call("GET", `${base}${TICKETS}/${tid}`, { headers: asSupport }), 200);
  t.expect("[R10] delete ticket", await call("DELETE", `${base}${TICKETS}/${tid}`, { headers: as1 }), 200, 204);
}

/**
 * A direct scopeBy field whose caller value is a list (rule R30,
 * apsoai/cli#293), one case per scenario in features/293.feature. The caller
 * is a member of one organization whose allowed facilityId list is [f1, f2],
 * sent in the x-test-facility-ids header the main.ts fixture reads. Rows are
 * seeded and read back by a service caller, which no scope limits.
 */
async function listScope(base, t, user, support, service) {
  const VISITS = route("Visits");
  const NOTES = route("VisitNotes");
  const COMMENTS = route("VisitComments");
  const FACILITIES = route("Facilities");
  const label = (k, text) => `[R30] [293.${k}] ${text}`;
  const seed = async (url, body) => {
    const res = await call("POST", base + url, { headers: service, body });
    return t.expect(`[R30] a service caller seeds ${url} ${JSON.stringify(body)}`, res, 200, 201) ? res.json : undefined;
  };
  const org1 = await seed(ORGS, { name: "Clinic one" });
  const org2 = await seed(ORGS, { name: "Clinic two" });
  if (!org1 || !org2) return;
  const [o1, o2] = [String(org1.id), String(org2.id)];
  // Facilities f1, f2 and f3 of organization 1, by the ids the database gave them.
  const F = {};
  for (const name of ["f1", "f2", "f3"]) {
    const row = await seed(FACILITIES, { name, organizationId: Number(o1) });
    if (!row) return;
    F[name] = String(row.id);
  }
  const facilities = (list) => ({ "x-test-facility-ids": JSON.stringify(list.map((name) => F[name])) });
  const me = { ...user(o1), ...facilities(["f1", "f2"]) };
  const visit = (organizationId, facility) => seed(VISITS, { title: `Visit ${facility}`, organizationId: Number(organizationId), facilityId: F[facility] });
  const v1 = await visit(o1, "f1");
  const v2 = await visit(o1, "f2");
  const v3 = await visit(o1, "f3");
  const v4 = await visit(o2, "f1");
  if (!v1 || !v2 || !v3 || !v4) return;
  const note = (facility, visitId) => ({ title: `Note ${facility}`, organizationId: Number(o1), facilityId: F[facility], visitId });
  const n1 = await seed(NOTES, note("f1", v1.id));
  const n3 = await seed(NOTES, note("f3", v1.id));
  const n4 = await seed(NOTES, note("f3", v2.id));
  const c1 = await seed(COMMENTS, { body: "Comment", visitId: v1.id });
  if (!n1 || !n3 || !n4 || !c1) return;

  const idsOf = (list) => list.map((r) => String(r.id)).sort();
  const exactly = (res, expected) => res.status === 200 && JSON.stringify(idsOf(rows(res.json))) === JSON.stringify(idsOf(expected));
  const has = (res, row) => res.status === 200 && rows(res.json).some((r) => String(r.id) === String(row.id));
  const total = (res) => res.headers?.get("content-range")?.split("/")[1];
  const shown = (res) => `${res.status} Content-Range ${res.headers?.get("content-range")} ${res.text.slice(0, 200)}`;
  const get = (url, headers = me) => call("GET", base + url, { headers });
  const counted = (url, headers = me) => call("GET", base + url, { headers: { ...headers, prefer: "count=exact" } });
  const one = (row) => `${VISITS}/${row.id}`;
  // The row as stored, read by the service caller.
  const stored = async (row) => (await get(one(row), service)).json;
  const unchanged = async (row) => {
    const now = await stored(row);
    return Boolean(now) && String(now.facilityId) === String(row.facilityId) && String(now.organizationId) === String(row.organizationId) && now.title === row.title;
  };
  const allVisits = async () => rows((await get(`${VISITS}?limit=100`, service)).json);
  const embed = (relation, row, headers = me) => get(`${VISITS}?select=*,${relation}(*)&id=eq.${row.id}`, headers);

  // Reads.
  const listed = await counted(VISITS);
  t.assert(label(1, "a list returns only rows whose facilityId is in the caller's list, and counts only them"), exactly(listed, [v1, v2]) && total(listed) === "2", shown(listed));
  t.expect(label(3, "a get of a row whose facilityId is outside the list is refused"), await get(one(v3)), 403);
  for (const [query, expected] of [
    [`facilityId=eq.${F.f3}`, []],
    [`or=(facilityId.eq.${F.f3},facilityId.eq.${F.f1})`, [v1]],
    [`facilityId=in.(${F.f1},${F.f2},${F.f3})`, [v1, v2]],
  ]) {
    const res = await get(`${VISITS}?${query}`);
    t.assert(label(7, `?${query} returns only rows in the list`), exactly(res, expected), shown(res));
  }
  const empty = { ...user(o1), ...facilities([]) };
  const nothing = await counted(VISITS, empty);
  t.assert(label(8, "an empty list lists no rows and counts none"), exactly(nothing, []) && total(nothing) === "0", shown(nothing));
  t.expect(label(8, "an empty list: a get is refused"), await get(one(v1), empty), 403);
  t.expect(label(8, "an empty list: a create is refused"), await call("POST", base + VISITS, { headers: empty, body: { title: "Empty", facilityId: F.f1 } }), 403);
  t.expect(label(8, "an empty list: an update is refused"), await call("PATCH", base + one(v1), { headers: empty, body: { title: "Empty" } }), 403);
  t.expect(label(8, "an empty list: a delete is refused"), await call("DELETE", base + one(v1), { headers: empty }), 403);
  t.expect(label(9, "a row in the list but in another organization is refused"), await get(one(v4)), 403);
  t.assert(label(9, "a row in the list but in another organization is not listed"), listed.status === 200 && !has(listed, v4), shown(listed));
  const embedded = await embed("visitNotes", v1);
  const loaded = rows(embedded.json).find((r) => String(r.id) === String(v1.id));
  t.assert(label(13, "an embed onto an entity scoped by the same list loads only rows in the list"), embedded.status === 200 && Boolean(loaded) && JSON.stringify(idsOf(loaded.visitNotes ?? [])) === JSON.stringify(idsOf([n1])), shown(embedded));
  t.expect(label(19, "an embed onto an entity whose nested scope resolves to the list is refused"), await embed("visitComments", v1), 403);
  t.expect(label(19, "a list of an entity whose nested scope resolves to the list is refused"), await get(COMMENTS), 403);
  const kept = await embed("visitNotes", v2);
  const parent = rows(kept.json).find((r) => String(r.id) === String(v2.id));
  t.assert(label(22, "an embed keeps a parent whose children are all outside the list"), kept.status === 200 && Boolean(parent) && Array.isArray(parent.visitNotes) && parent.visitNotes.length === 0, shown(kept));
  const none = await embed("visitNotes", v2, empty);
  t.assert(label(22, "an embed with an empty list returns no rows"), exactly(none, []), shown(none));

  // A single scope value behaves as before: no header, Project scoped by organizationId alone.
  const plain = user(o1);
  const project = await call("POST", base + PROJECTS, { headers: plain, body: { title: "Single value", organizationId: Number(o2) } });
  t.assert(label(10, "a create with one scope value stores the caller's value"), project.status === 201 && String(project.json?.organizationId) === o1, shown(project));
  const projects = await get(PROJECTS, plain);
  t.assert(label(10, "a list with one scope value returns the caller's rows only"), projects.status === 200 && rows(projects.json).length > 0 && rows(projects.json).every((r) => String(r.organizationId) === o1), shown(projects));
  if (project.json?.id) await call("DELETE", `${base}${PROJECTS}/${project.json.id}`, { headers: plain });
  for (const [caller, headers] of [["a user with the support role", { ...support(o1), ...facilities(["f1", "f2"]) }], ["a service caller", service]]) {
    const res = await get(VISITS, headers);
    t.assert(label(11, `${caller} is not limited by the list`), has(res, v3), shown(res));
  }

  // Writes refused, and nothing changes.
  const before = (await allVisits()).length;
  const notes = async () => rows((await get(`${NOTES}?limit=100`, service)).json).length;
  t.expect(label(5, "a create naming a facilityId outside the list is refused"), await call("POST", base + VISITS, { headers: me, body: { title: "Outside", facilityId: F.f3 } }), 403);
  t.expect(label(6, "a create naming no facilityId is refused"), await call("POST", base + VISITS, { headers: me, body: { title: "None" } }), 403);
  for (const [what, bulk] of [["one row outside the list", [{ title: "In", facilityId: F.f1 }, { title: "Out", facilityId: F.f3 }]], ["one row with no facilityId", [{ title: "In", facilityId: F.f1 }, { title: "None" }]]]) {
    t.expect(label(15, `a bulk create with ${what} is refused`), await call("POST", `${base}${VISITS}/bulk`, { headers: me, body: { bulk } }), 403);
  }
  t.expect(label(20, "a single-row create outside the list is refused when the body also carries a bulk row inside it"), await call("POST", base + VISITS, { headers: me, body: { title: "Outside", facilityId: F.f3, bulk: [{ title: "In", facilityId: F.f1 }] } }), 403);
  t.assert(label(5, "no Visit row was added by a refused create"), (await allVisits()).length === before);
  t.expect(label(12, "an update moving a row outside the list is refused when the body also carries a bulk array"), await call("PATCH", base + one(v1), { headers: me, body: { facilityId: F.f3, bulk: [] } }), 403);
  t.expect(label(12, "an update moving a row outside the list is refused"), await call("PATCH", base + one(v1), { headers: me, body: { facilityId: F.f3 } }), 403);
  t.expect(label(16, "a replace naming no facilityId is refused"), await call("PUT", base + one(v1), { headers: me, body: { title: "Replaced" } }), 403);
  for (const value of [null, [F.f1], {}]) {
    t.expect(label(17, `an update with facilityId ${JSON.stringify(value)} is refused`), await call("PATCH", base + one(v1), { headers: me, body: { facilityId: value } }), 403);
  }
  t.expect(label(21, "a facility update that moves a visit outside the list is refused"), await call("PATCH", `${base}${FACILITIES}/${F.f3}`, { headers: me, body: { visits: [{ id: v1.id }] } }), 403);
  t.assert(label(12, "the refused updates left the row unchanged"), await unchanged(v1));
  for (const [method, body] of [["PATCH", { title: "Taken" }], ["PUT", { title: "Taken", facilityId: F.f1 }], ["DELETE", undefined]]) {
    t.expect(label(4, `${method} of a row outside the list is refused`), await call(method, base + one(v3), { headers: me, body }), 403);
  }
  t.assert(label(4, "the refused writes left the row outside the list unchanged"), await unchanged(v3));
  const notesBefore = await notes();
  t.expect(label(18, "a foreign key to a row outside the list is refused"), await call("POST", base + NOTES, { headers: me, body: note("f1", v3.id) }), 403);
  t.assert(label(18, "the refused create added no note"), (await notes()) === notesBefore);
  t.expect(label(18, "a foreign key to a row inside the list is allowed"), await call("POST", base + NOTES, { headers: me, body: note("f1", v1.id) }), 201);

  // Writes allowed.
  const created = await call("POST", base + VISITS, { headers: me, body: { title: "Mine", facilityId: F.f2, organizationId: Number(o2) } });
  if (t.expect(label(2, "a create naming a facilityId in the list is allowed"), created, 201)) {
    const row = await stored(created.json);
    t.assert(label(2, "the row stores the body's facilityId and the caller's organizationId"), String(row?.facilityId) === F.f2 && String(row?.organizationId) === o1, JSON.stringify(row));
  }
  // v1's notes and comments go first: a row another row points at cannot be deleted.
  for (const url of [NOTES, COMMENTS]) {
    for (const row of rows((await get(`${url}?limit=100`, service)).json)) await call("DELETE", `${base}${url}/${row.id}`, { headers: service });
  }
  t.expect(label(14, "a get of a row in the list is allowed"), await get(one(v1)), 200);
  t.expect(label(14, "an update naming no facilityId is allowed"), await call("PATCH", base + one(v1), { headers: me, body: { title: "Checked" } }), 200);
  const checked = await stored(v1);
  t.assert(label(14, "the update kept the row's facilityId and organizationId"), String(checked?.facilityId) === F.f1 && String(checked?.organizationId) === o1 && checked?.title === "Checked", JSON.stringify(checked));
  t.expect(label(14, "an update to another facilityId in the list is allowed"), await call("PATCH", base + one(v1), { headers: me, body: { facilityId: F.f2 } }), 200);
  t.assert(label(14, "the row moved to that facilityId"), String((await stored(v1))?.facilityId) === F.f2);
  t.expect(label(14, "a delete of a row in the list is allowed"), await call("DELETE", base + one(v1), { headers: me }), 200, 204);
}

/** scopeBy "project.organizationId": a Task belongs to its project's tenant. */
async function nestedScope(base, t, as1, as2, pid) {
  const TASKS = route("Tasks");
  const theirProject = await call("POST", base + PROJECTS, { headers: as2, body: { title: "Theirs" } });
  if (!t.expect("[R6] other tenant creates a project", theirProject, 200, 201)) return;
  const pid2 = theirProject.json.id;
  const task = await call("POST", base + TASKS, { headers: as1, body: { title: "Ship it", projectId: pid } });
  if (t.expect("[R6] create task under own project", task, 200, 201)) {
    const tid = task.json.id;
    const mine = await call("GET", base + TASKS, { headers: as1 });
    t.assert("[R6] own task list includes the task", mine.status === 200 && rows(mine.json).some((x) => x.id === tid), `${mine.status} ${mine.text.slice(0, 200)}`);
    const theirs = await call("GET", base + TASKS, { headers: as2 });
    t.assert("[R6] other tenant's task list excludes the task", theirs.status === 200 && !rows(theirs.json).some((x) => x.id === tid), `${theirs.status} ${theirs.text.slice(0, 200)}`);
    t.expect("[R6] other tenant cannot read the task", await call("GET", `${base}${TASKS}/${tid}`, { headers: as2 }), 403, 404);
    t.expect("[R8] task cannot move to another tenant's project", await call("PATCH", `${base}${TASKS}/${tid}`, { headers: as1, body: { projectId: pid2 } }), 403);
    // Two hops (scopeBy "task.project.organizationId"): a Step belongs to its task's project's tenant.
    const STEPS = route("Steps");
    const step = await call("POST", base + STEPS, { headers: as1, body: { title: "Draft", taskId: tid } });
    if (t.expect("[R6] create step under own task (two hops)", step, 200, 201)) {
      const sid = step.json.id;
      const mySteps = await call("GET", base + STEPS, { headers: as1 });
      t.assert("[R6] own step list includes the step", mySteps.status === 200 && rows(mySteps.json).some((x) => x.id === sid), `${mySteps.status} ${mySteps.text.slice(0, 200)}`);
      const theirSteps = await call("GET", base + STEPS, { headers: as2 });
      t.assert("[R6] other tenant's step list excludes the step", theirSteps.status === 200 && !rows(theirSteps.json).some((x) => x.id === sid), `${theirSteps.status} ${theirSteps.text.slice(0, 200)}`);
      t.expect("[R6] other tenant cannot read the step", await call("GET", `${base}${STEPS}/${sid}`, { headers: as2 }), 403, 404);
      t.expect("[R6] other tenant cannot delete the step", await call("DELETE", `${base}${STEPS}/${sid}`, { headers: as2 }), 403, 404);
      t.expect("[R8] cannot create a step under another tenant's task", await call("POST", base + STEPS, { headers: as2, body: { title: "Sneak", taskId: tid } }), 403);
      t.expect("[R6] delete step", await call("DELETE", `${base}${STEPS}/${sid}`, { headers: as1 }), 200, 204);
    }
    t.expect("[R6] delete task", await call("DELETE", `${base}${TASKS}/${tid}`, { headers: as1 }), 200, 204);
  }
  t.expect("[R8] cannot create a task under another tenant's project", await call("POST", base + TASKS, { headers: as2, body: { title: "Sneak", projectId: pid } }), 403);
  const empty = await call("GET", base + TASKS, { headers: as2 });
  t.assert("[R6] tenant with no tasks lists none", empty.status === 200 && rows(empty.json).length === 0, `${empty.status} ${empty.text.slice(0, 200)}`);
  t.expect("[R6] delete other tenant's project", await call("DELETE", `${base}${PROJECTS}/${pid2}`, { headers: as2 }), 200, 204);
}

/**
 * @Scoped on hand-written routes (apsoai/cli#312, features/312.feature). The
 * controllers are REPORTS above. as(roles, org) signs a user of that tenant;
 * noTenant has no tenant claim; apiKey is a service caller.
 */
async function customRoutes(base, t, as, noTenant, apiKey, project) {
  const member = (org) => as(["member"], org);
  const support = (org) => as(["support"], org);
  const ids = (res) => rows(res.json).map((r) => r.id);
  const orgs = [];
  for (const name of ["Custom 1", "Custom 2", "Custom 3"]) {
    const org = await call("POST", base + ORGS, { headers: apiKey, body: { name } });
    if (!t.expect("[R6] [312] create organization", org, 200, 201)) return;
    orgs.push(String(org.json.id));
  }
  const [o1, o2, o3] = orgs;
  const make = async (url, headers, body) => {
    const res = await call("POST", base + url, { headers, body });
    return t.expect("[R6] [312] create " + url + " row", res, 200, 201) ? res.json : undefined;
  };
  const p1 = await make(PROJECTS, member(o1), { title: "Custom P1" });
  const p2 = await make(PROJECTS, member(o2), { title: "Custom P2 secret" });
  if (!p1 || !p2) return;
  const k1 = await make(route("Tasks"), member(o1), { title: "K1", projectId: p1.id });
  const k2 = await make(route("Tasks"), member(o2), { title: "K2", projectId: p2.id });
  const t2 = await make(route("Tickets"), member(o2), { title: "T2" });
  if (!k1 || !k2 || !t2) return;
  const R = base + "/reports/projects";
  const get = (url, headers) => call("GET", url, { headers });

  const own = await get(R + "/" + p1.id, member(o1));
  t.assert("[R6] [312.1] a decorated custom route returns a row in the caller's tenant", own.status === 200 && own.json?.id === p1.id, own.status + " " + own.text.slice(0, 200));
  const other = await get(R + "/" + p2.id, member(o1));
  t.assert("[R6] [312.2] a decorated custom route answers 403 for a row in another tenant", other.status === 403 && !other.text.includes(p2.title), other.status + " " + other.text.slice(0, 200));

  const noTenantList = await get(R, noTenant);
  t.assert("[R9] [312.3] a decorated custom route answers 403 for a caller with no tenant", noTenantList.status === 403 && /No tenant in the auth context/.test(noTenantList.text), noTenantList.status + " " + noTenantList.text.slice(0, 200));
  t.expect("[R9] [312.3] a caller with no tenant cannot read a row through a decorated custom route", await get(R + "/" + p1.id, noTenant), 403);

  const list = await get(R, member(o1));
  t.assert("[R6] [312.4] a decorated custom list route returns only the caller's tenant rows", list.status === 200 && ids(list).includes(p1.id) && !ids(list).includes(p2.id), list.status + " " + list.text.slice(0, 200));

  const created = await call("POST", R, { headers: member(o1), body: { title: "Custom", organizationId: Number(o2) } });
  const stored = created.status === 201 ? await get(base + PROJECTS + "/" + created.json?.id, member(o1)) : created;
  t.assert("[R8] [312.5] a decorated custom write route stores the caller's tenant over the one in the body", created.status === 201 && stored.status === 200 && String(stored.json?.organizationId) === o1, created.status + " " + stored.status + " " + stored.text.slice(0, 200));

  const leak = await call("POST", base + "/reports/tickets", { headers: member(o1), body: { title: "Leak", projectId: p2.id } });
  const leaked = await get(base + route("Tickets") + "?title=eq.Leak", apiKey);
  t.assert("[R8] [312.6] a decorated custom write route refuses a foreign key to another tenant's row", leak.status === 403 && leaked.status === 200 && rows(leaked.json).length === 0, leak.status + " " + leaked.status + " " + leaked.text.slice(0, 200));

  const T = base + "/reports/tickets/" + t2.id;
  const bySupport = await get(T, support(o1));
  t.assert("[R10] [312.7] a bypass role reaches another tenant's row through a decorated custom route", bySupport.status === 200 && bySupport.json?.id === t2.id, bySupport.status + " " + bySupport.text.slice(0, 200));
  t.expect("[R6] [312.7] a member without the bypass role cannot", await get(T, member(o1)), 403);

  const byKey = await get(R + "/" + p2.id, apiKey);
  t.assert("[R10] [312.8] a service caller passes a decorated custom route without a tenant", byKey.status === 200 && byKey.json?.id === p2.id, byKey.status + " " + byKey.text.slice(0, 200));

  t.expect("[R6] [312.10] a custom route without the decorator behaves as it does today", await get(base + "/reports/raw-projects/" + p2.id, member(o1)), 200);
  t.expect("[R6] [312.10] the generated route still refuses the same row", await get(base + PROJECTS + "/" + p2.id, member(o1)), 403);

  const unnamed = await get(R + "/by-key/" + p2.id, member(o1));
  t.assert("[R6] [312.13] a decorated route whose parameters do not name the entity key is refused before the handler", unnamed.status === 403 && /The route does not name the key of Project/.test(unnamed.text), unnamed.status + " " + unnamed.text.slice(0, 200));

  const summary = await get(R + "/" + p1.id + "/summary", member(o1));
  t.assert("[R6] [312.14] a key option maps a custom route parameter to the entity key", summary.status === 200 && summary.json?.id === p1.id, summary.status + " " + summary.text.slice(0, 200));
  t.expect("[R6] [312.14] the mapped key is checked against the caller's tenant", await get(R + "/" + p2.id + "/summary", member(o1)), 403);

  t.expect("[R6] [312.15] a decorated custom update is held to the caller's tenant", await call("PATCH", R + "/" + p2.id, { headers: member(o1), body: { title: "Taken" } }), 403);
  t.expect("[R6] [312.15] a decorated custom delete is held to the caller's tenant", await call("DELETE", R + "/" + p2.id, { headers: member(o1) }), 403);
  const p2After = await get(base + PROJECTS + "/" + p2.id, member(o2));
  t.assert("[R6] [312.15] the other tenant's row keeps its title and exists", p2After.status === 200 && p2After.json?.title === p2.title, p2After.status + " " + p2After.text.slice(0, 200));
  t.expect("[R8] [312.15] a decorated custom update of an own row", await call("PATCH", R + "/" + p1.id, { headers: member(o1), body: { title: "Renamed", organizationId: Number(o2) } }), 200);
  const p1After = await get(base + PROJECTS + "/" + p1.id, member(o1));
  t.assert("[R8] [312.15] a decorated custom update keeps the caller's tenant", p1After.status === 200 && p1After.json?.title === "Renamed" && String(p1After.json?.organizationId) === o1, p1After.status + " " + p1After.text.slice(0, 200));

  t.expect("[R6] [312.16] a decorated POST action on another tenant's row is refused", await call("POST", R + "/" + p2.id + "/archive", { headers: member(o1), body: {} }), 403);
  t.expect("[R6] [312.16] a decorated POST action on an own row", await call("POST", R + "/" + p1.id + "/archive", { headers: member(o1), body: {} }), 201);

  const all = await get(R, apiKey);
  t.assert("[R10] [312.17] a service caller lists every tenant through a decorated list route", all.status === 200 && ids(all).includes(p1.id) && ids(all).includes(p2.id), all.status + " " + all.text.slice(0, 200));
  const supportList = await get(base + "/reports/tickets", support(o1));
  t.assert("[R10] [312.17] a bypass role lists every tenant through a decorated list route", supportList.status === 200 && ids(supportList).includes(t2.id), supportList.status + " " + supportList.text.slice(0, 200));

  const tasks = await get(base + "/reports/tasks", member(o1));
  t.assert("[R6] [312.18] a decorated list route for a nested-scope entity returns only the caller's tenant rows", tasks.status === 200 && ids(tasks).includes(k1.id) && !ids(tasks).includes(k2.id), tasks.status + " " + tasks.text.slice(0, 200));
  const none = await get(base + "/reports/tasks", member(o3));
  t.assert("[R6] [312.18] a tenant with no projects gets an empty list", none.status === 200 && Array.isArray(none.json) && none.json.length === 0, none.status + " " + none.text.slice(0, 200));

  const raw = await get(base + "/reports/raw-projects", member(o1));
  t.assert("[R0] [312.19] @ScopeWhere on a route without @Scoped fails closed", raw.status === 500 && !raw.text.includes(String(p1.title)) && !raw.text.includes(String(p2.title)), raw.status + " " + raw.text.slice(0, 200));

  for (const entity of ["Invoice", "Projct"]) await scopedStartup(t, project, entity);
}

/**
 * [312.9] A copy of the built service whose reports/projects controller names
 * an entity that is not tenant-scoped exits at start-up, before it listens.
 */
async function scopedStartup(t, project, entity) {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "apso-scoped-"));
  let child;
  try {
    for (const name of fs.readdirSync(project)) {
      if (name === "node_modules" || name === "dist") continue;
      fs.cpSync(path.join(project, name), path.join(copy, name), { recursive: true });
    }
    fs.symlinkSync(path.join(project, "node_modules"), path.join(copy, "node_modules"), "dir");
    const file = path.join(copy, "src", "extensions", "reports.controller.ts");
    const source = fs.readFileSync(file, "utf8");
    const from = "@Controller('reports/projects')\n@Scoped('Project')";
    if (!source.includes(from)) throw new Error("reports.controller.ts: the reports/projects decorator was not found");
    fs.writeFileSync(file, source.replace(from, "@Controller('reports/projects')\n@Scoped('" + entity + "')"));
    sh("npm", ["run", "build"], { cwd: copy });
    const port = await freePort();
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("APSO_")));
    child = spawn(process.execPath, ["dist/main"], { cwd: copy, env: { ...env, APP_PORT: String(port), DATABASE_TYPE: "postgres", DATABASE_SYNC: "false" } });
    let log = "";
    child.stdout.on("data", (d) => (log += d));
    child.stderr.on("data", (d) => (log += d));
    let answered = false;
    const deadline = Date.now() + 30000;
    while (child.exitCode === null && Date.now() < deadline) {
      // A port that opens and never answers must not hold the run past the limit.
      const left = Math.max(1, deadline - Date.now());
      try {
        const res = await fetch("http://127.0.0.1:" + port + "/health", { signal: AbortSignal.timeout(left) });
        if (res.status) answered = true;
      } catch {
        // Refused, or no answer before the deadline.
      }
      await sleep(250);
    }
    const message = "@Scoped('" + entity + "'): " + entity + " is not a tenant-scoped entity";
    t.assert("[R0] [312.9] @Scoped('" + entity + "') stops the service at start-up", child.exitCode !== null && child.exitCode !== 0 && log.includes(message) && !answered, "exit " + child.exitCode + " answered=" + answered + " " + log.slice(-500));
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

/** Prove that an extension service scopes its own reads and writes. */
async function scopedRepositoryCase(name, provider, boot) {
  const t = checker(name);
  const { base } = await boot({ APSO_API_KEY: KEY });
  const tenant = (organizationId) => ({
    authorization: `Bearer ${mint(provider.claims(organizationId), provider.signWith)}`,
  });
  const projects = [];
  for (const name of ["Reports A", "Reports B"]) {
    const organization = await call("POST", base + ORGS, { headers: key(KEY), body: { name } });
    if (!t.expect("[R6] [384] create a tenant", organization, 201)) return t.failures;
    const headers = tenant(String(organization.json.id));
    const project = await call("POST", base + PROJECTS, { headers, body: { title: name } });
    if (!t.expect("[R6] [384] create a project", project, 201)) return t.failures;
    projects.push({ headers, id: project.json.id, title: name, organizationId: String(organization.json.id) });
  }
  const [a, b] = projects;
  const extension = base + "/reports/scoped-repository";
  const own = await call("GET", extension, { headers: a.headers });
  t.assert("[R6] [384.1] the extension returns the caller's project",
    own.status === 200 && rows(own.json).some((row) => row.id === a.id), own.text);
  const other = await call("GET", extension, { headers: b.headers });
  t.assert("[R6] [384.2] each tenant sees only its own projects through the extension",
    own.status === 200 && other.status === 200 &&
    rows(other.json).some((row) => row.id === b.id) &&
    rows(own.json).every((row) => String(row.organizationId) === a.organizationId) &&
    rows(other.json).every((row) => String(row.organizationId) === b.organizationId),
    `${own.text} ${other.text}`);

  const renamed = await call("PATCH", `${extension}/${a.id}`, {
    headers: a.headers, body: { title: "Own report" },
  });
  t.assert("[R8] [384] the extension updates a project in the caller's tenant",
    renamed.status === 200 && renamed.json?.title === "Own report", renamed.text);
  const refused = await call("PATCH", `${extension}/${b.id}`, {
    headers: a.headers, body: { title: "Another report" },
  });
  const reread = await call("GET", `${base}${PROJECTS}/${b.id}`, { headers: b.headers });
  t.assert("[R8] [384.3] the extension refuses the write and keeps the other project's title",
    refused.status === 404 && reread.status === 200 && reread.json?.title === b.title,
    `${refused.text} ${reread.text}`);

  const background = await call("GET", `${extension}/background`, { headers: a.headers });
  t.assert("[R9] [384.4] an extension read without a request is refused",
    background.status === 200 && background.json?.refused === true, background.text);
  return t.failures;
}

async function agentRoleCase(name, p, boot) {
  const t = checker(name);
  const { base } = await boot({ APSO_API_KEY: KEY });
  const organizations = await Promise.all(["Grant tenant", "Other tenant"].map((name) =>
    call("POST", base + ORGS, { headers: key(KEY), body: { name } })
  ));
  const seeded = organizations.map((res, i) => t.expect(`[R33] seed organization ${i + 1}`, res, 201, 200));
  if (!seeded.every(Boolean)) return t.failures;
  const [tenant, otherTenant] = organizations.map(({ json }) => String(json.id));
  const as = (roles, org = tenant, extra = {}) => ({
    authorization: `Bearer ${mint({ ...p.claims(org), app_metadata: { org_id: org, roles }, ...extra }, p.signWith)}`,
  });
  const invoices = base + route("Invoices");
  const owner = as(["owner"]);
  const agent = (role, org = tenant) => as([role], org, { aud: `${base}/mcp` });
  const row = await call("POST", invoices, { headers: owner, body: { total: 100, organizationId: Number(tenant) } });
  if (t.expect("[R33] owner creates an invoice", row, 201, 200)) {
    const patch = (headers) => call("PATCH", `${invoices}/${row.json.id}`, { headers, body: { total: 120 } });
    t.expect("[R33] listed owner's agent updates", await patch(agent("owner")), 200);
    t.expect("[R33] admin updates directly", await patch(as(["admin"])), 200);
    t.expect("[R33] admin's agent needs a grant", await patch(agent("admin")), 403);
    const grant = await call("POST", base + route("RolePermissions"), {
      headers: owner, body: { role: "admin", permission: "agent:invoice:update" },
    });
    t.expect("[R33] owner grants agent updates", grant, 201, 200);
    t.expect("[R33] admin's agent updates in the granting tenant", await patch(agent("admin")), 200);
    t.expect("[R33] admin's agent in another tenant is refused", await patch(agent("admin", otherTenant)), 403);
  }
  return t.failures;
}

async function jwtCase(name, p, boot, project) {
  const t = checker(name);
  // The Supabase-shaped case also runs with an API key set; the others run with keys off.
  const s = await boot(name === "jwt" ? { APSO_API_KEY: KEY } : {});
  const { base } = s;
  const bearer = (token) => ({ authorization: `Bearer ${token}` });
  const sign = (claims, opts = {}) => mint(claims, { ...p.signWith, ...opts });
  const valid = (org) => bearer(sign(p.claims(org ?? "1")));
  const reject = async (label, headers) =>
    t.expect(label, await call("GET", base + ORGS, { headers }), 401);

  t.expect("[R1] /health is public", await call("GET", `${base}/health`), 200);
  await reject("[R1] no credentials", {});
  await reject("[R2] garbage token", bearer("not.a.jwt"));
  await reject("[R2] expired token", bearer(sign({ ...p.claims("1"), exp: Math.floor(Date.now() / 1000) - 60 })));
  await reject("[R2,R3] wrong issuer", bearer(sign({ ...p.claims("1"), iss: "https://evil.example/" })));
  await reject("[R3] no issuer", bearer(sign({ ...p.claims("1"), iss: undefined })));
  if (p.wrongAudience) await reject("[R2] wrong audience", bearer(sign({ ...p.claims("1"), ...p.wrongAudience })));
  if (p.unauthorizedParty) await reject("[R2] azp not an authorized party", bearer(sign({ ...p.claims("1"), ...p.unauthorizedParty })));
  await reject("[R2] signed by another key", bearer(sign(p.claims("1"), p.impostor ?? { key: impostor.privateKey })));
  await reject('[R2] alg "none"', bearer(mint(p.claims("1"), { alg: "none" })));
  await reject("[R2] HS256 signed with the public key", bearer(mint(p.claims("1"), { alg: "HS256", key: signing.publicKey.export({ type: "spki", format: "pem" }) })));
  await reject("[R2] no subject", bearer(sign({ ...p.claims("1"), sub: undefined })));
  if (name === "jwt" && language === "typescript") {
    // Note is not an MCP tool. This runs before the CRUD cases, which need an ordinary
    // user token to work, so a too-broad agent test fails a case for R32 (apsoai/cli#285).
    const plain = await call("GET", base + route("Notes"), { headers: valid("1") });
    t.assert("[R32] a token for the service's own audience reaches a route that is not a tool", plain.status === 200 && !plain.text.includes("This route is not an MCP tool"), `${plain.status} ${plain.text.slice(0, 200)}`);
  }

  // Only the Supabase-shaped case maps a roles array we can set per token.
  const support = name === "jwt" ? (org) => bearer(sign({ ...p.claims(org), app_metadata: { org_id: org, roles: ["support"] } })) : undefined;
  await crudAndScope(base, t, valid, valid, bearer(sign(p.claims(undefined))), support);
  await textTenant(base, t, valid("org_2NNEqL2nrIRd"), valid("org_9ybsU1dN2dKf"), bearer(sign(p.claims(undefined))), name === "jwt" ? key(KEY) : undefined);
  const asUser = (sub, tenant) => bearer(sign({ ...p.claims(tenant), sub }));
  await idScope(base, t, asUser(ID_1, ID_2), asUser(ID_2, ID_1), bearer(sign({ ...p.claims(undefined), sub: ID_1 })));
  if (name === "jwt" && language === "typescript") await listScope(base, t, valid, support, key(KEY));
  if (name === "jwt") {
    const as = (roles, org = "1", extra = {}) => bearer(sign({ ...p.claims(org), app_metadata: { org_id: org, roles }, ...extra }));
    await rolePermissions(base, t, as(["owner"]), as(["member"]), as(["member"], "2"), as(["member"], "1", { permissions: ["invoice:delete", "invoice:approve"] }), (permissions) => as(["member"], "1", { permissions }));
    await mcpTools(base, t, as(["owner"]), as(["member"]), as(["owner"], "2"), as(["owner"], "1", { aud: `${base}/mcp` }));
    if (language === "typescript") await customRoutes(base, t, (roles, org) => as(roles, org), bearer(sign(p.claims(undefined))), key(KEY), project);
  }
  if (language === "typescript") {
    const user = { type: "user", userId: p.claims("1").sub, tenantId: "1" };
    requestLine(t, "a signed-in user is a user caller with its tenant", await logged(s, "GET", ORGS, { headers: valid("1") }), 200, user, undefined);
    requestLine(t, "an expired token is refused by the auth guard", await logged(s, "GET", ORGS, { headers: bearer(sign({ ...p.claims("1"), exp: Math.floor(Date.now() / 1000) - 60 })) }), 401, ANONYMOUS, "invalid token");
    requestLine(t, "no token is refused by the auth guard", await logged(s, "GET", ORGS), 401, ANONYMOUS, "no bearer token provided");
    requestLine(t, "a caller with no tenant is refused by the scope guard", await logged(s, "GET", PROJECTS, { headers: bearer(sign(p.claims(undefined))) }), 403, { type: "user", userId: p.claims("1").sub }, "no tenant");
    requestLine(t, "a row outside the tenant is refused by the scope guard", await logged(s, "GET", `${PROJECTS}/999999`, { headers: valid("1") }), 403, user, "outside the tenant scope");
    requestLine(t, "a relation outside the tenant is refused by the relation check", await logged(s, "GET", `${ORGS}?select=*,projects(*)`, { headers: valid("1") }), 403, user, "relation outside the tenant scope");
  }
  if (name === "jwt" && language === "typescript") {
    const member = bearer(sign({ ...p.claims("1"), app_metadata: { org_id: "1", roles: ["member"] } }));
    requestLine(t, "a role outside the list is refused by the permission guard", await logged(s, "GET", route("Invoices"), { headers: member }), 403, { type: "user", userId: p.claims("1").sub, tenantId: "1" }, "missing permission invoice:read");
    requestLine(t, "a role outside the list is refused through a select embed by the relation check", await logged(s, "GET", `${ORGS}?select=*,invoices(*)`, { headers: member }), 403, { type: "user", userId: p.claims("1").sub, tenantId: "1" }, "missing permission invoice:read");
    requestLine(t, "a role outside a hand-written route's own permission is refused by the permission guard", await logged(s, "POST", `${route("Invoices")}/1/approve`, { headers: member }), 403, { type: "user", userId: p.claims("1").sub, tenantId: "1" }, "missing permission invoice:approve");
    // A token issued for the MCP address is an agent's: it reaches a hand-written route marked @McpTool (apsoai/cli#285).
    // This provider's claims give tenant "1" the owner role.
    const ownerAgent = bearer(sign({ ...p.claims("1"), aud: `${base}/mcp` }));
    const approved = await call("POST", `${base}${route("Invoices")}/1/approve`, { headers: ownerAgent });
    t.assert("[R31] an agent token reaches the hand-written tool route POST /invoices/:id/approve as owner", approved.status === 201 && approved.json?.approved === true, `${approved.status} ${approved.text.slice(0, 200)}`);
  }
  if (name === "jwt") {
    await keyNextToSignIn(base, t, valid("1"), bearer(sign({ ...p.claims("1"), app_metadata: { org_id: "1", roles: ["member"] } })));
    const platform = await boot({ ...PLATFORM, ...(TWO_ADDRESSES ? { APSO_INTERNAL_AUTH_ISSUER: APSO_ISSUER } : {}) });
    await gatewayNextToSignIn(platform.base, t, bearer(sign(p.claims("1"))));
  } else {
    t.expect("[R14] keys off: a request that sends x-api-key is refused, valid user token or not", await call("GET", base + ORGS, { headers: { ...valid("1"), "x-api-key": KEY } }), 401);
  }
  await schemaCases(p, boot, t, sign);
  return t.failures;
}

/**
 * The cases that follow from the schema (src/lib/access/cases.ts): two seeded
 * tenants, then every scoped entity against each way a query or a body could
 * reach the other tenant, plus permissions and MCP tools where the schema has
 * them. Runs on a fresh database with an API key set, which seeds the rows.
 */
async function schemaCases(p, boot, t, sign) {
  const { base } = await boot({ APSO_API_KEY: KEY });
  const rolesClaim = authTypes.resolveJwtAuth(p.auth).claims.roles;
  const claimsFor = ({ tenant, roles = [] } = {}) => {
    const claims = p.claims(tenant);
    // Clerk's role claim (o.rol) is one role, not a list.
    if (roles.length > 0) access.setClaim(claims, rolesClaim, p.auth.provider === "clerk" ? roles[0] : roles);
    return claims;
  };
  const user = (caller) => ({ authorization: `Bearer ${sign(claimsFor(caller))}` });
  // A token issued for the MCP address (start() sets MCP_RESOURCE_URL to it). These providers take a plain JWT
  // there; a better-auth leg would sign with typ at+jwt and an azp.
  const agent = (caller) => ({ authorization: `Bearer ${sign({ ...claimsFor(caller), aud: `${base}/mcp` })}` });
  const { entities: parsed, relationshipMap } = parser.parseApsorcV2({
    version: 2,
    rootFolder: "src",
    entities: entities(p.auth).filter((e) => !OWN_CASES.has(e.name)),
    relationships: relationships(p.auth).filter((r) => !OWN_CASES.has(r.from)),
  });
  await access.runAccessCases({
    base,
    model: access.buildModel(parsed, relationshipMap, language, p.auth),
    t,
    key: key(KEY),
    user,
    agent,
    roles: Boolean(rolesClaim),
    mcp: (headers) => access.connectMcp(base, headers),
    log: console.log,
    warn: (line) => warnings.add(line),
  });
}

async function postgrestAccessCase(name, provider, boot) {
  const t = checker(name);
  await schemaCases(provider, boot, t, (claims) => mint(claims, provider.signWith));
  return t.failures;
}

async function pythonPostgrestOnlyCase(name, provider, boot) {
  const t = checker(name);
  const { base } = await boot({ APSO_API_KEY: KEY });
  const service = key(KEY);
  const org = await call("POST", base + ORGS, { headers: service, body: { name: "North" } });
  const otherOrg = await call("POST", base + ORGS, { headers: service, body: { name: "South" } });
  if (!t.expect("[R10] create the first organization", org, 201) ||
      !t.expect("[R10] create the second organization", otherOrg, 201)) return t.failures;
  const as = (id, roles) => {
    const claims = provider.claims(String(id));
    return { authorization: `Bearer ${mint({ ...claims, app_metadata: { ...claims.app_metadata, roles } }, provider.signWith)}` };
  };
  const member = as(org.json.id, ["member"]);
  const owner = as(org.json.id, ["owner"]);
  const otherOwner = as(otherOrg.json.id, ["owner"]);
  const url = base + PROJECTS;
  const create = (headers, title, page) => call("POST", url, { headers, body: { title, page } });
  const [alpha, beta, other] = await Promise.all([
    create(member, "Alpha", 1), create(member, "Beta", 2), create(otherOwner, "Alpha", 1),
  ]);
  if (![alpha, beta, other].every((row) => t.expect("[R6] create a project in its caller's tenant", row, 201))) return t.failures;
  const get = (query = "", headers = service) => call("GET", url + query, { headers });
  const filtered = await get("?title=eq.Alpha");
  t.assert("[R7] [325.1] a column filter works without a dialect header",
    filtered.status === 200 && filtered.json?.length === 2 && filtered.headers.get("content-range") === "0-1/*", filtered.text);
  const plain = await get();
  t.assert("[R7] [325.7] a plain list returns a JSON array", plain.status === 200 && Array.isArray(plain.json) && plain.json.length === 3, plain.text);
  const own = await get("?page=eq.2", member);
  t.assert("[R6] [325.10] a PostgREST filter on the page column returns the caller's row",
    own.status === 200 && own.json?.length === 1 && own.json[0].id === beta.json.id, own.text);

  const refused = (label, response, parameter) =>
    t.assert(label, response.status === 400 && response.json?.detail?.includes(`'${parameter}' query parameter is nestjsx syntax`), response.text);
  for (const [param, value] of Object.entries({ fields: "id", filter: "id||$notnull", or: "id||$notnull",
    join: "organization", sort: "id,DESC", s: "{}", per_page: "1000", page: "1", cache: "0" })) {
    refused(`[R7] [325.2] refuse the legacy ${param} parameter`, await get(`?${new URLSearchParams({ [param]: value })}`), param);
  }
  t.expect("[R7] [325.3] refuse the legacy dialect header on a list", await get("", { ...service, "x-crud-dialect": "nestjsx" }), 400);
  refused("[R7] [325.4] refuse a legacy join on a read by ID", await call("GET", `${url}/${alpha.json.id}?join=organization`, { headers: service }), "join");
  refused("[R7] [325.5] refuse a bracketed legacy key", await get("?filter[]=eq.Alpha"), "filter");
  refused("[R7] [325.6] [325.11] refuse a signed-in caller's legacy filter with legacy config present", await get("?filter=id%7C%7C%24notnull", member), "filter");
  t.expect("[R7] [325.9] refuse the legacy dialect header on a read by ID",
    await call("GET", `${url}/${alpha.json.id}`, { headers: { ...service, "x-crud-dialect": "nestjsx" } }), 400);
  refused("[R7] [325.13] check legacy join syntax for a role without related read permission", await get("?join=organization", member), "join");
  t.expect("[R11] [325.13] keep permission checks on valid PostgREST embeds", await get("?select=id,organization(id)", member), 403);

  const mcpProject = await create(owner, "MCP fixture", 2);
  if (!t.expect("[R7] create the project for MCP filters", mcpProject, 201)) return t.failures;
  const connect = async (headers) => {
    const client = new Client({ name: "python-postgrest-smoke", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
    return client;
  };
  const [asOwner, asOther] = await Promise.all([connect(owner), connect(otherOwner)]);
  try {
    const listed = (await asOwner.listTools()).tools;
    const text = (result) => result.content?.[0]?.text ?? "";
    const rowsOf = (result) => result.isError ? undefined : rows(JSON.parse(text(result)));
    const props = listed.find((tool) => tool.name === "list_projects")?.inputSchema?.properties ?? {};
    t.assert("[R21] [325.8] the MCP list schema exposes an op.value filter for the page column",
      props.page?.type === "string" && /op\.value/.test(props.page?.description), JSON.stringify(props.page));
    await postgrestTools(base, t, { owner, otherOwner, asOwner, asOther, listed, project: mcpProject.json, rowsOf, text });
  } finally {
    await Promise.all([asOwner.close(), asOther.close()]);
  }
  return t.failures;
}

async function pythonCustomScopeCase(name, provider, boot, project) {
  const t = checker(name);
  const { base } = await boot({ APSO_API_KEY: KEY });
  const as = (org) => ({
    authorization: `Bearer ${mint(provider.claims(org), provider.signWith)}`,
  });
  await customScope(base, t, as, as(undefined), key(KEY));
  badScopeStartup(t, project);
  return t.failures;
}

/**
 * Hand-written routes and queries in a Python service (apsoai/cli#314): the
 * routes in SCOPED_ROUTES, on a fresh database with an API key set. Each case
 * names its rule and then its scenario in features/314.feature.
 */
async function customScope(base, t, as, noTenant, svc) {
  const CUSTOM = `${base}/api/custom`;
  const TASKS = route("Tasks");
  const org1 = await call("POST", base + ORGS, { headers: svc, body: { name: "Acme" } });
  const org2 = await call("POST", base + ORGS, { headers: svc, body: { name: "Beta" } });
  if (!t.expect("[R10] create organization for the custom routes", org1, 200, 201) || !t.expect("[R10] create second organization for the custom routes", org2, 200, 201)) return;
  const [id1, id2] = [String(org1.json.id), String(org2.json.id)];
  const [as1, as2] = [as(id1), as(id2)];
  const [titleA, titleB] = ["Project A 314", "Project B 314"];
  const a = await call("POST", base + PROJECTS, { headers: as1, body: { title: titleA } });
  const b = await call("POST", base + PROJECTS, { headers: as2, body: { title: titleB } });
  if (!t.expect("[R6] tenant 1 creates Project A", a, 200, 201) || !t.expect("[R6] tenant 2 creates Project B", b, 200, 201)) return;
  const [pa, pb] = [a.json.id, b.json.id];
  const ta = await call("POST", base + TASKS, { headers: as1, body: { title: "TA", projectId: pa } });
  const tb = await call("POST", base + TASKS, { headers: as2, body: { title: "TB", projectId: pb } });
  if (!t.expect("[R6] tenant 1 creates Task TA under Project A", ta, 200, 201) || !t.expect("[R6] tenant 2 creates Task TB under Project B", tb, 200, 201)) return;
  const [ida, idb] = [ta.json.id, tb.json.id];
  const stored = async (url) => (await call("GET", base + url, { headers: svc })).json;
  const ids = (res) => (Array.isArray(res.json) ? res.json.map((r) => r.id) : []);

  t.expect("[R1] [314.11] a custom router outside the autogen router refuses a request with no credential", await call("GET", `${CUSTOM}/projects/${pa}`), 401);

  const mine = await call("GET", `${CUSTOM}/projects/${pa}`, { headers: as1 });
  t.assert("[R6] [314.1] scoped() returns a row in the caller's tenant", mine.status === 200 && mine.json?.id === pa, `${mine.status} ${mine.text.slice(0, 200)}`);
  const theirs = await call("GET", `${CUSTOM}/projects/${pb}`, { headers: as1 });
  t.assert("[R6] [314.2] scoped() answers 403 for another tenant's row", theirs.status === 403 && !theirs.text.includes(titleB), `${theirs.status} ${theirs.text.slice(0, 200)}`);
  const none = await call("GET", `${CUSTOM}/projects/${pa}`, { headers: noTenant });
  t.assert("[R9] [314.3] scoped() answers 403 for a caller with no tenant", none.status === 403 && none.text.includes("No tenant in the auth context"), `${none.status} ${none.text.slice(0, 200)}`);
  const ping = await call("GET", `${CUSTOM}/projects/scoped-ping`, { headers: noTenant });
  const pingMine = await call("GET", `${CUSTOM}/projects/scoped-ping`, { headers: as1 });
  t.assert("[R9] [314.3] scoped() answers 403 for a caller with no tenant on a route whose path names no row", ping.status === 403 && ping.text.includes("No tenant in the auth context") && pingMine.status === 200, `${ping.status} ${ping.text.slice(0, 200)} member=${pingMine.status}`);

  const list = await call("GET", `${CUSTOM}/projects`, { headers: as1 });
  const count = await call("GET", `${CUSTOM}/projects/count`, { headers: as1 });
  const generated = await call("GET", base + PROJECTS, { headers: as1 });
  t.assert(
    "[R6] [314.4] ScopedQuery.all() and .count() return only the caller's tenant rows",
    list.status === 200 && list.json.every((r) => String(r.organizationId) === id1) && ids(list).includes(pa) && count.status === 200 && count.json?.count === rows(generated.json).length && count.json?.count === list.json.length,
    `${list.status} ${list.text.slice(0, 200)} count=${count.text.slice(0, 100)} generated=${rows(generated.json).length}`
  );
  const byId = await call("GET", `${CUSTOM}/projects/by-id/${pb}`, { headers: as1 });
  t.assert("[R6] [314.5] ScopedQuery.get() finds no row of another tenant (404)", byId.status === 404 && !byId.text.includes(titleB), `${byId.status} ${byId.text.slice(0, 200)}`);

  const created = await call("POST", `${CUSTOM}/projects`, { headers: as1, body: { title: "Mine", organizationId: Number(id2) } });
  const kept = created.status === 201 ? await stored(`${PROJECTS}/${created.json.id}`) : undefined;
  t.assert("[R8] [314.6] ScopedQuery.add() sets the tenant field from the caller", created.status === 201 && String(kept?.organizationId) === id1, `${created.status} ${created.text.slice(0, 200)} stored=${JSON.stringify(kept)}`);
  const noList = await call("GET", `${CUSTOM}/projects`, { headers: noTenant });
  t.assert("[R9] [314.7] ScopedQuery refuses a caller with no tenant", noList.status === 403 && noList.text.includes("No tenant in the auth context"), `${noList.status} ${noList.text.slice(0, 200)}`);

  const all = rows((await call("GET", base + PROJECTS, { headers: svc })).json).filter((r) => [id1, id2].includes(String(r.organizationId)));
  const job = await call("GET", `${CUSTOM}/jobs/project-count`, { headers: svc });
  t.expect("[R10] [314.8] a tenant caller cannot request the service count", await call("GET", `${CUSTOM}/jobs/project-count`, { headers: as1 }), 403);
  t.assert("[R10] [314.8] .unscoped() counts every tenant's rows", job.status === 200 && job.json?.count === all.length && all.length >= 3, `${job.status} ${job.text.slice(0, 200)} expected=${all.length}`);

  const tasks = await call("GET", `${CUSTOM}/tasks`, { headers: as1 });
  t.assert("[R6] [314.9] ScopedQuery limits an entity scoped through a parent", tasks.status === 200 && ids(tasks).includes(ida) && !ids(tasks).includes(idb), `${tasks.status} ${tasks.text.slice(0, 200)}`);

  const taken = await call("PATCH", `${CUSTOM}/projects/${pb}`, { headers: as1, body: { title: "Taken" } });
  const bAfter = await stored(`${PROJECTS}/${pb}`);
  t.assert("[R6] [314.12] ScopedQuery.update() leaves another tenant's row unchanged (404)", taken.status === 404 && bAfter?.title === titleB && String(bAfter?.organizationId) === id2, `${taken.status} stored=${JSON.stringify(bAfter)}`);
  const moved = await call("PATCH", `${CUSTOM}/tasks/${ida}`, { headers: as1, body: { projectId: pb } });
  const taAfter = await stored(`${TASKS}/${ida}`);
  t.assert("[R6] [314.13] ScopedQuery.update() cannot move a row under another tenant's parent (403)", moved.status === 403 && taAfter?.projectId === pa, `${moved.status} ${moved.text.slice(0, 200)} stored=${JSON.stringify(taAfter)}`);
  const task = await call("POST", `${CUSTOM}/tasks`, { headers: as1, body: { title: "Quarterly report", projectId: pa } });
  t.assert("[R8] [314.13] ScopedQuery.add() accepts a parent in the caller's tenant",
    task.status === 201 && task.json?.projectId === pa, task.text);
  if (task.status === 201) {
    const taskId = task.json.id;
    const change = await call("PATCH", `${CUSTOM}/tasks/${taskId}`, {
      headers: as1, body: { title: "Updated report", projectId: pa },
    });
    const storedTask = await stored(`${TASKS}/${taskId}`);
    t.assert("[R8] [314.13] ScopedQuery.update() keeps an authorized parent and commits the write",
      change.status === 200 && storedTask?.title === "Updated report" && storedTask?.projectId === pa,
      change.text);
  }
  const removed = await call("DELETE", `${CUSTOM}/projects/${pb}`, { headers: as1 });
  const still = await call("GET", `${base}${PROJECTS}/${pb}`, { headers: svc });
  t.assert("[R6] [314.14] ScopedQuery.delete() does not remove another tenant's row (404)", removed.status === 404 && still.status === 200, `${removed.status} stored=${still.status}`);

  const service = await call("GET", `${CUSTOM}/projects`, { headers: svc });
  t.assert("[R10] [314.15] a service caller is not limited by ScopedQuery", service.status === 200 && ids(service).includes(pa) && ids(service).includes(pb), `${service.status} ${service.text.slice(0, 200)}`);
  const orphan = await call("POST", `${CUSTOM}/tasks`, { headers: noTenant, body: { title: "Orphan" } });
  const orphans = rows((await call("GET", base + TASKS, { headers: svc })).json).filter((r) => r.title === "Orphan");
  t.assert("[R9] [314.16] ScopedQuery.add() on an entity scoped through a parent refuses a caller with no tenant", orphan.status === 403 && orphan.text.includes("No tenant in the auth context") && orphans.length === 0, `${orphan.status} ${orphan.text.slice(0, 200)} stored=${orphans.length}`);
}

/**
 * scoped() on an entity with no scopeBy stops the service as it starts
 * (apsoai/cli#314). A separate process with its own entry module, so the
 * project's app/main.py and the running service are not touched.
 */
function badScopeStartup(t, project) {
  const bad = path.join(project, "app", "extensions", "smoke_bad_scope.py");
  const entry = path.join(project, "smoke_bad_entry.py");
  fs.writeFileSync(bad, 'from app.autogen.auth import scoped\n\nscoped("Organization")\n');
  fs.writeFileSync(entry, "from app.main import app as application  # noqa: F401\nfrom app.extensions import smoke_bad_scope  # noqa: F401\n");
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("APSO_")));
    const r = spawnSync(path.join(project, ".venv", "bin", "python"), ["-m", "uvicorn", "smoke_bad_entry:application", "--host", "127.0.0.1", "--port", "0"], { cwd: project, env, encoding: "utf8", timeout: 30000 });
    const out = `${r.stdout}${r.stderr}`;
    t.assert('[R0] [314.10] scoped("Organization") on an entity with no scopeBy stops the service at start-up', r.status !== 0 && r.status !== null && out.includes('scoped("Organization"): Organization has no scopeBy'), `exit ${r.status} ${out.slice(-400)}`);
  } finally {
    fs.rmSync(bad, { force: true });
    fs.rmSync(entry, { force: true });
  }
}

// ---------- build time (R26, R27) ----------

/** The generate tool inside `apso mcp serve` is a second way to generate; it writes the access marker too. */
async function serveToolMarker(project) {
  const t = checker("generate");
  const rcPath = path.join(project, ".apsorc");
  const rc = { ...JSON.parse(fs.readFileSync(rcPath, "utf8")), version: 2, language, entities: entities(), relationships: relationships(), auth: undefined };
  fs.writeFileSync(rcPath, JSON.stringify(rc, null, 2));
  const marker = path.join(project, ".apso", "manifest.json");
  fs.rmSync(marker, { force: true });
  const client = new Client({ name: "auth-smoke-serve", version: "1" });
  await client.connect(new StdioClientTransport({ command: CLI, args: ["mcp", "serve"], cwd: project, env: process.env, stderr: "ignore" }));
  const result = await client.callTool({ name: "scaffold_api", arguments: { language } }).finally(() => client.close());
  const manifest = fs.existsSync(marker) ? JSON.parse(fs.readFileSync(marker, "utf8")) : {};
  // scaffold_api does not update .apso/autogen.lock (cli#456), so the next generate would stop.
  sh(CLI, ["generate", "--language", language, "--force"], { cwd: project });
  t.assert("[R20] the generate tool of apso mcp serve writes the access marker", !result.isError && manifest.accessContract === 1, `${JSON.stringify(manifest)} ${JSON.stringify(result.content).slice(0, 300)}`);
  return t.failures;
}

/** `apso generate` must fail for a schema it cannot enforce, and say why. */
function buildTimeCases(project, fresh) {
  const t = checker("generate");
  const jwtAuth = { provider: "jwt", jwt: { issuer: "https://issuer.apso.test" }, claims: { workspaceId: "org_id" } };
  const org = { name: "Organization", fields: [{ name: "name", type: "text" }] };
  const doc = (extra) => ({ name: "Doc", fields: [{ name: "title", type: "text" }], ...extra });
  const rcPath = path.join(project, ".apsorc");
  const rc = JSON.parse(fs.readFileSync(rcPath, "utf8"));
  const refuses = (label, schema, pattern) => {
    fs.writeFileSync(rcPath, JSON.stringify({ ...rc, version: 2, language, relationships: [], auth: undefined, ...schema }, null, 2));
    const r = spawnSync(CLI, ["generate", "--language", language], { cwd: project, encoding: "utf8" });
    const out = `${r.stdout}${r.stderr}`.replace(/\s+/g, " ");
    t.assert(label, r.status !== 0 && pattern.test(out), `exit ${r.status}: ${out.slice(-400)}`);
    // apso schema validate runs the same checks, so it refuses the same schema for the same reason.
    const v = spawnSync(CLI, ["schema", "validate", "--local"], { cwd: project, encoding: "utf8" });
    // oclif wraps a long error over several lines, each starting with "›".
    const said = `${v.stdout}${v.stderr}`.replace(/[\s›]+/g, " ");
    t.assert(`${label}, and apso schema validate agrees`, v.status !== 0 && pattern.test(said), `exit ${v.status}: ${said.slice(-400)}`);
  };
  {
    // A tenant scope with no tenant claim is a warning: generate and validate succeed and say which provider.
    fs.writeFileSync(rcPath, JSON.stringify({ ...rc, version: 2, language, auth: { provider: "auth0", jwt: { issuer: "https://issuer.apso.test/", audience: "api" } }, entities: [org, doc({ scopeBy: "organizationId" })], relationships: [{ from: "Organization", to: "Doc", type: "OneToMany" }] }, null, 2));
    for (const [what, args] of [["generate", generateArgs(project, fresh)], ["schema validate", ["schema", "validate", "--local"]]]) {
      const r = spawnSync(CLI, args, { cwd: project, encoding: "utf8" });
      const out = `${r.stdout}${r.stderr}`.replace(/[\s›]+/g, " ");
      t.assert(`[R27] apso ${what} succeeds and warns when a provider has no tenant claim for a tenant scope`, r.status === 0 && /auth provider "auth0" \(https:\/\/issuer\.apso\.test\/\) has no tenant claim, but Doc is tenant-scoped/.test(out), `exit ${r.status}: ${out.slice(-400)}`);
    }
  }
  refuses("[R27] generate refuses OAuth scopes without a JWT sign-in provider", { auth: { scopes: true }, entities: [doc({ mcp: ["read"] })] }, /auth\.scopes needs a JWT sign-in provider/);
  // Permissions and MCP tools are generated in every language, so their schema checks run in each.
  if (language === "typescript")
    refuses("[R27] generate refuses mcp role lists without JWT sign-in", { entities: [doc({ mcp: { read: ["owner"] } })] }, /agent role lists need an auth block/);
  refuses("[R27] generate refuses permissions without sign-in", { entities: [doc({ permissions: { read: ["owner"] } })] }, /permissions.*auth block/);
  refuses("[R27] generate refuses a grants entity anyone can write", { auth: jwtAuth, entities: [doc({ permissions: { read: ["owner"] } }), { name: "RolePermission", fields: [{ name: "role", type: "text" }, { name: "permission", type: "text" }] }] }, /grant themselves any permission/);
  refuses("[R27] generate refuses a grants entity with no tenant in a tenant-scoped schema", { auth: jwtAuth, entities: [org, doc({ scopeBy: "organizationId", permissions: { read: ["owner"] } }), { name: "RolePermission", permissions: { create: ["owner"], update: ["owner"], delete: ["owner"] }, fields: [{ name: "role", type: "text" }, { name: "permission", type: "text" }] }], relationships: [{ from: "Organization", to: "Doc", type: "OneToMany" }] }, /every tenant/);
  // The tenant on a create always comes from the caller, so the option that kept the body's tenant is gone.
  refuses("[R6,R8] generate refuses scopeOptions.enforceOn", { auth: jwtAuth, entities: [org, doc({ scopeBy: "organizationId", scopeOptions: { enforceOn: ["find", "get"] } })], relationships: [{ from: "Organization", to: "Doc", type: "OneToMany" }] }, /enforceOn is no longer an option.*on[\s›]+every[\s›]+operation.*service[\s›]+caller/);
  for (const value of [false, true])
    refuses(`[R8] generate refuses scopeOptions.injectOnCreate (${value})`, { auth: jwtAuth, entities: [org, doc({ scopeBy: "organizationId", scopeOptions: { injectOnCreate: value } })], relationships: [{ from: "Organization", to: "Doc", type: "OneToMany" }] }, /injectOnCreate is no longer an option.*always[\s›]+comes[\s›]+from[\s›]+the[\s›]+caller.*can[\s›]+set[\s›]+any[\s›]+tenant/);
  // A scope on an id does not say whose id it is, so the schema must.
  refuses("[R27] generate refuses a scope on id with no idIs", { auth: jwtAuth, entities: [doc({ scopeBy: "id" })] }, /Doc\.scopeBy "id" must say which ID it means.*"idIs":"user".*"idIs":"tenant"/);
  if (language !== "typescript") {
    // What this language cannot build it refuses, so a schema is never half applied.
    refuses("[R26] generate refuses a field type this language cannot build", { entities: [doc({ fields: [{ name: "title", type: "text" }, { name: "address", type: "inet" }] })] }, /does[\s›]+not[\s›]+support[\s›]+field[\s›]+type[\s›]+"inet"/);
  }
  // Every sign-in provider is a JWT provider in every language; the removed ones and an incomplete one fail.
  refuses("[R27] generate refuses more than one sign-in provider", { auth: [jwtAuth, { provider: "auth0", jwt: { issuer: "https://other.apso.test/" } }], entities: [doc({})] }, /only one sign-in provider/);
  refuses("[R27] generate refuses the removed custom-db-session provider", { auth: { provider: "custom-db-session" }, entities: [doc({})] }, /"custom-db-session" was removed/);
  refuses("[R27] generate refuses the removed api-key provider", { auth: { provider: "api-key" }, entities: [doc({})] }, /"api-key" was removed/);
  refuses("[R27] generate refuses better-auth without its url", { auth: { provider: "better-auth" }, entities: [doc({})] }, /auth\.url/);
  return t.failures;
}

/**
 * All operations on Invoice and mcp: ["read"] on Project. Tools are the API's own
 * routes, so every call below has to pass the same guards a REST call does.
 */
async function mcpTools(base, t, owner, member, otherOwner, ownerForMcp) {
  const connect = async (headers) => {
    const client = new Client({ name: "auth-smoke", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
    return client;
  };
  const text = (result) => result.content?.[0]?.text ?? "";
  const rowsOf = (result) => (result.isError ? undefined : rows(JSON.parse(text(result))));
  const [asOwner, asMember, asOther] = await Promise.all([connect(owner), connect(member), connect(otherOwner)]);

  // OAuth sign-in discovery: no token gets the 401 that points a client at
  // the metadata, and the metadata names the identity provider.
  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const anonymous = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(rpc),
  });
  const challenge = anonymous.headers.get("www-authenticate") ?? "";
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
  t.assert("[R22] mcp without credentials is a 401 that names the sign-in metadata", anonymous.status === 401 && Boolean(metadataUrl), `${anonymous.status} ${challenge}`);
  const metadata = metadataUrl ? await call("GET", metadataUrl) : { json: undefined, text: "" };
  t.assert(
    "[R22] mcp sign-in metadata names the token issuer and this endpoint",
    metadata.json?.resource === `${base}/mcp` && Array.isArray(metadata.json?.authorization_servers) && metadata.json.authorization_servers.length === 1,
    metadata.text
  );
  const badToken = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer not.a.jwt" },
    body: JSON.stringify(rpc),
  });
  t.assert("[R22] mcp with a bad token is a 401 invalid_token", badToken.status === 401 && (badToken.headers.get("www-authenticate") ?? "").includes("invalid_token"));
  // An MCP client asks the identity provider for a token for the MCP URL.
  const issuedForMcp = await (await connect(ownerForMcp)).listTools().then((r) => r.tools.length, () => 0);
  t.assert("[R22] mcp accepts a token issued for the MCP endpoint's URL", issuedForMcp > 0);

  const listed = (await asOwner.listTools()).tools;
  const names = listed.map((tool) => tool.name).sort();
  // approve_invoice is the hand-written route the TypeScript project adds.
  const expected = [...(language === "typescript" ? ["approve_invoice"] : []), "create_invoice", "delete_invoice", "get_invoice", "get_organization", "get_project", "get_ticket", "list_invoices", "list_organizations", "list_projects", "list_tickets", "update_invoice"];
  t.assert("[R21] mcp lists only the opted-in operations", JSON.stringify(names) === JSON.stringify(expected), names.join(","));
  if (language !== "typescript") {
    // Python reads these from its OpenAPI document; Go has none, so the CLI writes them from .apsorc.
    const schema = (name) => listed.find((tool) => tool.name === name)?.inputSchema?.properties ?? {};
    t.assert("[R21] mcp create tool's schema has the entity's fields under body", schema("create_invoice").body?.properties?.total?.type === "integer", JSON.stringify(schema("create_invoice")).slice(0, 300));
    t.assert("[R21] mcp get tool's schema has id", "id" in schema("get_invoice"));
  }

  const denied = await asMember.callTool({ name: "list_invoices", arguments: {} });
  t.assert("[R23] mcp call by a member lacks invoice:read", denied.isError === true && text(denied).includes("invoice:read"), text(denied));

  // Invoice carries the permissions; Project carries the tenant scope.
  const created = await asOwner.callTool({ name: "create_invoice", arguments: { body: { total: 7, organizationId: 1 } } });
  const invoice = created.isError ? {} : JSON.parse(text(created));
  t.assert("[R23] mcp create by the owner works", !created.isError && invoice.total === 7, text(created));
  const mine = rowsOf(await asOwner.callTool({ name: "list_invoices", arguments: { limit: 100 } }));
  t.assert("[R23] mcp list shows the owner its invoice", mine?.some((row) => row.id === invoice.id) === true);

  const project = await call("POST", base + PROJECTS, { headers: owner, body: { title: "mcp scoped", organizationId: 2 } });
  if (!t.expect("[R23] create a project over REST for the mcp scope checks", project, 200, 201)) return;
  const own = rowsOf(await asOwner.callTool({ name: "list_projects", arguments: { limit: 100 } }));
  t.assert("[R23] mcp list shows the owner its project", own?.some((row) => row.id === project.json.id) === true);
  const theirs = rowsOf(await asOther.callTool({ name: "list_projects", arguments: { limit: 100 } }));
  t.assert("[R23] mcp list hides it from another tenant", theirs !== undefined && !theirs.some((row) => row.id === project.json.id));
  const crossGet = await asOther.callTool({ name: "get_project", arguments: { id: project.json.id } });
  t.assert("[R23] mcp get by id is refused across tenants", crossGet.isError === true, text(crossGet));
  await postgrestTools(base, t, { owner, otherOwner, asOwner, asOther, listed, project: project.json, rowsOf, text });
  if (language === "typescript") {
    // The hand-written route is checked by the permission it names.
    const memberApprove = await asMember.callTool({ name: "approve_invoice", arguments: { id: invoice.id } });
    t.assert("[R23] mcp approve by a member lacks invoice:approve", memberApprove.isError === true && text(memberApprove).includes("invoice:approve"), text(memberApprove));
    const approved = await asOwner.callTool({ name: "approve_invoice", arguments: { id: invoice.id } });
    t.assert("[R23] mcp approve by the owner works", !approved.isError && text(approved).includes('"approved":true'), text(approved));
  }
  const memberDelete = await asMember.callTool({ name: "delete_invoice", arguments: { id: invoice.id } });
  t.assert("[R23] mcp delete by a member lacks invoice:delete", memberDelete.isError === true && text(memberDelete).includes("invoice:delete"), text(memberDelete));
  const removed = await asOwner.callTool({ name: "delete_invoice", arguments: { id: invoice.id } });
  t.assert("[R23] mcp delete by the owner works", !removed.isError, text(removed));
}

/**
 * The PostgREST list tool takes the same
 * arguments as the REST route's query, and a tool call or a count tells a
 * caller about its own tenant's rows only.
 */
async function postgrestTools(base, t, { owner, otherOwner, asOwner, asOther, listed, project, rowsOf, text }) {
  const schema = listed.find((tool) => tool.name === "list_projects")?.inputSchema?.properties ?? {};
  t.assert(
    "[R21] mcp list tool's schema has select, order, limit, offset, or, and, a filter per column, and no nestjsx parameter",
    ["select", "order", "limit", "offset", "or", "and", "id", "title", "organizationId", ...(language === "python" ? [] : ["embedded"])].every((k) => k in schema) && !["filter", "join", "sort", "s", "fields", "per_page", "cache"].some((k) => k in schema),
    Object.keys(schema).join(",")
  );
  const description = listed.find((tool) => tool.name === "list_projects")?.description ?? "";
  t.assert("[R21] mcp list tool's description is in PostgREST terms", /op\.value/.test(description) && !/filter, sort, join/.test(description), description);

  // 26 more projects and a task for tenant 1, so it has more than the default page of 25. One project for tenant 2.
  const ids = [project.id];
  for (let i = 0; i < 26; i += 1) ids.push((await call("POST", base + PROJECTS, { headers: owner, body: { title: `mcp page ${i}` } })).json?.id);
  const theirs = await call("POST", base + PROJECTS, { headers: otherOwner, body: { title: project.title } });
  const task = await call("POST", base + route("Tasks"), { headers: owner, body: { title: "mcp task", projectId: project.id } });
  const theirTask = await call("POST", base + route("Tasks"), { headers: otherOwner, body: { title: "mcp task", projectId: theirs.json?.id } });
  if (!t.assert("[R23] create rows over REST for the PostgREST tool checks", ids.every((id) => id !== undefined) && [theirs, task, theirTask].every((r) => [200, 201].includes(r.status)), `${theirs.status} ${task.status} ${theirTask.status} ${theirTask.text.slice(0, 200)}`)) return;
  const idsOf = (result) => rowsOf(result)?.map((row) => row.id).sort((a, b) => a - b);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // A column filter. Both tenants have a project with this title.
  const byTitle = { title: `eq.${project.title}`, select: "id,title,organizationId" };
  const mine = await asOwner.callTool({ name: "list_projects", arguments: byTitle });
  t.assert("[R7,R23] mcp list with a column filter returns the caller's matching row", same(idsOf(mine), [project.id]), text(mine));
  const other = await asOther.callTool({ name: "list_projects", arguments: byTitle });
  t.assert("[R7,R23] mcp list with a column filter returns another tenant only its own matching row", same(idsOf(other), [theirs.json.id]), text(other));
  const rest = await call("GET", `${base}${PROJECTS}?title=${encodeURIComponent(byTitle.title)}&select=id,title,organizationId`, { headers: owner });
  t.assert("[R23] mcp list with a column filter gets the REST answer", rest.status === 200 && same(rowsOf(mine), rows(rest.json)), `${rest.status} ${rest.text.slice(0, 200)} / ${text(mine).slice(0, 200)}`);

  if (language !== "python") {
    // TypeScript and Go expose the embedded argument.
    const byTask = { select: "id,tasks!inner(id,title)", embedded: { "tasks.title": "eq.mcp task" } };
    const withTask = await asOwner.callTool({ name: "list_projects", arguments: byTask });
    t.assert("[R7,R23] mcp list with an embedded filter returns the caller's matching row", same(idsOf(withTask), [project.id]) && same(rowsOf(withTask)?.[0]?.tasks?.map((row) => row.id), [task.json.id]), text(withTask));
    const otherWithTask = await asOther.callTool({ name: "list_projects", arguments: byTask });
    t.assert("[R7,R23] mcp list with an embedded filter returns another tenant only its own matching row", same(idsOf(otherWithTask), [theirs.json.id]), text(otherWithTask));
  }

  // An embed the caller may not load is refused, by the tool as by the route.
  const refusedRest = await call("GET", `${base}${ORGS}?select=*,projects(*)`, { headers: owner });
  t.assert("[R7] a select embed of a relation outside the tenant scope is a 403 that names the relation", refusedRest.status === 403 && refusedRest.text.includes('The relation \\"projects\\" cannot be loaded'), `${refusedRest.status} ${refusedRest.text.slice(0, 200)}`);

  // The default page: 25 rows, and a count of the caller's rows only.
  // What the service caller sees of tenant 1 is the expected answer.
  const stored = await call("GET", `${base}${PROJECTS}?organizationId=eq.1&select=id&order=id.asc&limit=100`, { headers: key(KEY) });
  const own = rows(stored.json).map((row) => row.id);
  const total = own.length;
  t.assert("[R13] the service caller lists tenant 1's projects for the checks below", stored.status === 200 && ids.every((id) => own.includes(id)) && !own.includes(theirs.json.id), stored.text.slice(0, 200));
  const page = await fetch(`${base}${PROJECTS}`, { headers: language === "go" ? { ...owner, prefer: "count=exact" } : owner });
  t.assert("[R6] a full default page is a 206 whose Content-Range total is the caller's rows only", page.status === 206 && page.headers.get("content-range") === `0-24/${total}` && (await page.json()).length === 25, `${page.status} Content-Range ${page.headers.get("content-range")}`);
  const exact = await fetch(`${base}${PROJECTS}?limit=2&select=id`, { headers: { ...owner, prefer: "count=exact" } });
  t.assert("[R6] Prefer: count=exact counts the caller's rows only", exact.status === 206 && exact.headers.get("content-range") === `0-1/${total}` && exact.headers.get("preference-applied") === "count=exact", `${exact.status} Content-Range ${exact.headers.get("content-range")}`);
  if (language !== "python") {
    const partial = await asOwner.callTool({ name: "list_projects", arguments: { select: "id" } });
    t.assert("[R6,R23] mcp list with no limit says the result is partial and counts the caller's rows only", rowsOf(partial)?.length === 25 && partial.content?.[1]?.text === `Partial result: rows 0-24 of ${total}. Send limit and offset for the rest.`, JSON.stringify(partial.content).slice(0, 300));
  }
  const all = await asOwner.callTool({ name: "list_projects", arguments: { select: "id", limit: 100 } });
  t.assert("[R6,R23] mcp list with a limit returns every row of the caller's tenant and no other", same(idsOf(all), own) && all.content?.length === 1, text(all));

  // A nestjsx argument is not a tool argument: it never reaches the route.
  const legacy = await asOwner.callTool({ name: "list_projects", arguments: { filter: [["organizationId", "$eq", "2"].join("||")], join: ["organization"], limit: 100 } });
  t.assert("[R7,R23] mcp list given nestjsx arguments returns the caller's rows only", same(idsOf(legacy), own), text(legacy));
}

/**
 * permissions: { read: ["owner"], delete: ["owner"] } on Invoice; create is open.
 * Then runtime grants (RolePermission rows, scoped to the tenant) and a
 * permission carried in the token extend that, and nothing else does.
 */
async function rolePermissions(base, t, owner, member, otherMember, memberWithDelete, memberWith) {
  const INVOICES = route("Invoices");
  const GRANTS = route("RolePermissions");
  const org = await call("POST", base + ORGS, { headers: owner, body: { name: "Billing Co" } });
  if (!t.expect("[R11] create organization for invoices", org, 200, 201)) return;
  const created = await call("POST", base + INVOICES, { headers: member, body: { total: 100, organizationId: org.json.id } });
  if (!t.expect("[R11] member creates an invoice (create not restricted)", created, 200, 201)) return;
  const iid = created.json.id;
  t.expect("[R11] member cannot list invoices", await call("GET", base + INVOICES, { headers: member }), 403);
  t.expect("[R11] member cannot read an invoice", await call("GET", `${base}${INVOICES}/${iid}`, { headers: member }), 403);
  t.expect(`[R11] member cannot read invoices through a select embed`, await call("GET", `${base}${ORGS}?select=*,invoices(*)`, { headers: member }), 403);
  t.expect(`[R11] member lists organizations without a select embed`, await call("GET", base + ORGS, { headers: member }), 200);
  if (language === "go") t.expect("[R11] member cannot read invoices through a select embed spelled Invoices", await call("GET", `${base}${ORGS}?select=Invoices(*)`, { headers: member }), 400, 403);
  t.expect("[R11] member cannot delete an invoice", await call("DELETE", `${base}${INVOICES}/${iid}`, { headers: member }), 403);
  t.expect("[R11] owner lists invoices", await call("GET", base + INVOICES, { headers: owner }), 200);
  t.expect(`[R11] owner reads invoices through a select embed`, await call("GET", `${base}${ORGS}?select=*,invoices(*)`, { headers: owner }), 200);

  // A hand-written route that names its own permission: POST would otherwise
  // be checked as invoice:create, which members have.
  if (language === "typescript") {
    const APPROVE = `${base}${INVOICES}/${iid}/approve`;
    const refused = await call("POST", APPROVE, { headers: member });
    t.assert("[R11] member cannot approve an invoice (invoice:approve)", refused.status === 403 && refused.text.includes("invoice:approve"), `${refused.status} ${refused.text.slice(0, 200)}`);
    t.expect("[R11] owner approves an invoice", await call("POST", APPROVE, { headers: owner }), 200, 201);
    t.expect("[R11] member with invoice:approve in its token approves", await call("POST", APPROVE, { headers: memberWithDelete }), 200, 201);
    const approveGrant = await call("POST", base + GRANTS, { headers: owner, body: { role: "member", permission: "invoice:approve" } });
    if (t.expect("[R12] owner grants members invoice:approve", approveGrant, 200, 201)) {
      t.expect("[R12] member approves after the grant", await call("POST", APPROVE, { headers: member }), 200, 201);
      t.expect("[R12] member of another tenant still cannot approve", await call("POST", APPROVE, { headers: otherMember }), 403);
      t.expect("[R12] owner revokes the approve grant", await call("DELETE", `${base}${GRANTS}/${approveGrant.json.id}`, { headers: owner }), 200, 204);
      t.expect("[R12] member cannot approve after the revoke", await call("POST", APPROVE, { headers: member }), 403);
    }
    // The named permission is for that route only: it does not open the
    // entity's rows, directly or through a relation.
    const approver = memberWith(["invoice:approve"]);
    t.expect("[R11] a caller with only invoice:approve cannot list invoices", await call("GET", base + INVOICES, { headers: approver }), 403);
    t.expect("[R11] a caller with only invoice:approve cannot read invoices through a select embed", await call("GET", `${base}${ORGS}?select=*,invoices(*)`, { headers: approver }), 403);
  }

  // Runtime grants.
  t.expect("[R12] member cannot grant itself a permission", await call("POST", base + GRANTS, { headers: member, body: { role: "member", permission: "invoice:read" } }), 403);
  const grant = await call("POST", base + GRANTS, { headers: owner, body: { role: "member", permission: "invoice:read", organizationId: 2 } });
  if (t.expect("[R12] owner grants members invoice:read", grant, 200, 201)) {
    t.assert("[R12] grant is stored in the owner's tenant", String(grant.json?.organizationId) === "1", `organizationId=${grant.json?.organizationId}`);
    t.expect("[R12] member lists invoices after the grant", await call("GET", base + INVOICES, { headers: member }), 200);
    t.expect(`[R12] member reads invoices through a select embed after the grant`, await call("GET", `${base}${ORGS}?select=*,invoices(*)`, { headers: member }), 200);
    t.expect("[R12] member of another tenant still cannot list invoices", await call("GET", base + INVOICES, { headers: otherMember }), 403);
    t.expect("[R12] the grant does not include delete", await call("DELETE", `${base}${INVOICES}/${iid}`, { headers: member }), 403);
    t.expect("[R12] owner revokes the grant", await call("DELETE", `${base}${GRANTS}/${grant.json.id}`, { headers: owner }), 200, 204);
    t.expect("[R12] member cannot list invoices after the revoke", await call("GET", base + INVOICES, { headers: member }), 403);
  }

  // A permission in the token (Auth0 RBAC style). The claim is a list, or one
  // permission as a string; a string is never split on spaces.
  t.expect("[R11] a permissions claim that is one string grants that permission", await call("GET", base + INVOICES, { headers: memberWith("invoice:read") }), 200);
  t.expect("[R11] a space-separated permissions string is one name, not a list", await call("GET", base + INVOICES, { headers: memberWith("invoice:read invoice:delete") }), 403);
  t.expect("[R11] member with invoice:delete in its token deletes the invoice", await call("DELETE", `${base}${INVOICES}/${iid}`, { headers: memberWithDelete }), 200, 204);
}

// ---------- request log (@apso/logging, TypeScript) ----------

let logSeq = 0;
/** Make a request and find the request line the service wrote for it. */
async function logged(s, method, url, opts = {}) {
  const id = `smoke-log-${(logSeq += 1)}`;
  const res = await call(method, s.base + url, { ...opts, headers: { ...opts.headers, "x-request-id": id } });
  // The line is written when the response finishes, which can be just after the client has it.
  for (let i = 0; i < 20; i += 1) {
    for (const text of s.log().split("\n")) {
      if (!text.includes(`"requestId":"${id}"`)) continue;
      try {
        const line = JSON.parse(text);
        if (line.type === "request") return { res, line };
      } catch {
        // not a JSON line
      }
    }
    await sleep(100);
  }
  return { res, line: undefined };
}

/** The request line has this status, caller and refusal reason, and the id the response carries. */
function requestLine(t, label, { res, line }, status, caller, denied) {
  const ok = res.status === status && line?.status === status && line.requestId === res.requestId && JSON.stringify(line.caller) === JSON.stringify(caller) && line.denied === denied;
  t.assert(`[R24] log, ${label}`, ok, `${res.status} ${JSON.stringify(line)}`);
}

const ANONYMOUS = { type: "anonymous" };

/** The Lambda handler behind a local HTTP server, so the same requests reach it. */
const LAMBDA_ENTRY = "dist/lambda-smoke.js";
const LAMBDA_SERVER = `
const http = require('http');
const { handler } = require('./lambda');
http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c)).on('end', async () => {
    const [rawPath, rawQueryString = ''] = req.url.split('?');
    const out = await handler({
      version: '2.0', routeKey: '$default', rawPath, rawQueryString, headers: req.headers,
      body: Buffer.concat(chunks).toString() || undefined, isBase64Encoded: false,
      requestContext: { http: { method: req.method, path: rawPath, sourceIp: '127.0.0.1' } },
    }, {});
    res.writeHead(out.statusCode, out.headers);
    res.end(out.body);
  });
}).listen(process.env.APP_PORT, '127.0.0.1');
`;

/** Key callers and refusals in the request log, from main.ts and from lambda.ts. */
async function keyRequestLog(project, db, t, s) {
  const keyId = crypto.createHash("sha256").update(KEY).digest("hex").slice(0, 8);
  const lines = async (via, server) => {
    requestLine(t, `${via}: /health is anonymous`, await logged(server, "GET", "/health"), 200, ANONYMOUS, undefined);
    requestLine(t, `${via}: no credential is refused by the key guard`, await logged(server, "GET", ORGS), 401, ANONYMOUS, "no credential");
    requestLine(t, `${via}: a wrong key is refused by the key guard`, await logged(server, "GET", ORGS, { headers: key("sk_smoke_nope") }), 401, ANONYMOUS, "api key not recognised");
    requestLine(t, `${via}: a key caller is a service with the key's id`, await logged(server, "GET", ORGS, { headers: key(KEY) }), 200, { type: "service", keyId }, undefined);
    t.assert(`[R25] log, ${via}: no key is written to the log`, !server.log().includes(KEY) && !server.log().includes("sk_smoke_nope"));
    t.assert(`[R24] log, ${via}: Nest's own lines are JSON too`, !/\[Nest\]/.test(server.log()), server.log().slice(0, 300));
  };
  await lines("server", s);
  fs.writeFileSync(path.join(project, LAMBDA_ENTRY), LAMBDA_SERVER);
  const lambda = await start(project, db, { APSO_API_KEY: KEY }, LAMBDA_ENTRY);
  try {
    await lines("lambda", lambda);
  } finally {
    lambda.child.kill();
  }
}

// ---------- API keys (apsoai/cli#207; rules from apsoai/cli#208) ----------

const KEY = "sk_smoke_current";
const OLD_KEY = "sk_smoke_previous";
const SERVICE_ID = "svc_smoke";
let PLATFORM; // the environment the platform's provisioner sets; filled in once the JWKS server is up

const key = (k) => ({ "x-api-key": k });
const message = (res) => res.json?.message ?? res.json?.error ?? res.json?.detail?.message ?? "";
const bodyRequestId = (res) => res.json?.requestId ?? res.json?.detail?.requestId;
/** A token as the gateway signs it for a checked key. */
const serviceToken = (claims = {}, opts = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return { "x-apso-service-token": mint({ iss: PLATFORM.APSO_SERVICE_TOKEN_ISSUER, aud: SERVICE_ID, sub: "apikey:key_123", exp: now + 60, ...claims }, { key: gateway.privateKey, alg: "ES256", kid: "gw1", ...opts }) };
};

/** A 401 that explains nothing: the reason is in the service log under the request id. */
function plain401(t, label, res, log) {
  const id = bodyRequestId(res);
  t.assert(`${label}: plain 401 with a request id`, res.status === 401 && message(res) === "Unauthorized" && Boolean(id) && res.requestId === id, `${res.status} ${res.text.slice(0, 200)}`);
  t.assert(`${label}: the log line carries the request id`, Boolean(id) && log().includes(`request=${id}`));
}

/** A service caller: any route, every tenant's rows, its own tenant on create. */
async function serviceCaller(base, t, headers) {
  const org1 = await call("POST", base + ORGS, { headers, body: { name: "Acme" } });
  const org2 = await call("POST", base + ORGS, { headers, body: { name: "Beta" } });
  if (!t.expect("[R13] key caller creates an organization", org1, 200, 201) || !t.expect("[R13] key caller creates a second organization", org2, 200, 201)) return;
  const made = [];
  for (const org of [org1, org2]) {
    const p = await call("POST", base + PROJECTS, { headers, body: { title: `For ${org.json.name}`, organizationId: org.json.id } });
    if (!t.expect("[R13] key caller creates a project for a tenant it names", p, 200, 201)) return;
    t.assert("[R13] the project keeps the tenant the key caller sent", String(p.json?.organizationId) === String(org.json.id), `organizationId=${p.json?.organizationId}`);
    made.push(p.json.id);
  }
  // Earlier cases may have left more rows than the default page holds.
  const list = await call("GET", `${base}${PROJECTS}?limit=100`, { headers });
  t.assert("[R10] key caller lists every tenant's projects", list.status === 200 && made.every((id) => rows(list.json).some((p) => p.id === id)), `${list.status} ${list.text.slice(0, 200)}`);
  t.expect("[R10] key caller reads a project by id", await call("GET", `${base}${PROJECTS}/${made[1]}`, { headers }), 200);
  t.expect("[R13] key caller updates a project", await call("PATCH", `${base}${PROJECTS}/${made[1]}`, { headers, body: { title: "Renamed" } }), 200);
  for (const id of made) t.expect("[R13] key caller deletes a project", await call("DELETE", `${base}${PROJECTS}/${id}`, { headers }), 200, 204);
}

/** A service with no auth block: nothing configured, then each key source. */
async function keyCase(name, boot, project, db) {
  const t = checker(name);
  const everyRoute = async (label, headers, base) => {
    for (const [method, url] of [["GET", ORGS], ["POST", ORGS], ["GET", `${ORGS}/1`], ["PATCH", `${ORGS}/1`], ["DELETE", `${ORGS}/1`], ["GET", PROJECTS]])
      t.expect(`${label}: ${method} ${url}`, await call(method, base + url, { headers, body: method === "GET" || method === "DELETE" ? undefined : { name: "x" } }), 401);
  };

  // Nothing configured.
  let s = await boot();
  t.assert("[R14] start-up line: API keys are off", s.log().includes("[apso] API keys: off"), s.log().slice(-500));
  t.assert("[R0] start-up warning: the service will refuse every request, and the fix", /WARNING: .*refuses every request.*APSO_API_KEY/.test(s.log()));
  t.expect("[R1] /health is public", await call("GET", `${s.base}/health`), 200);
  await everyRoute("[R0] nothing configured, no credential", {}, s.base);
  await everyRoute("[R0] nothing configured, a key is sent", key(KEY), s.base);
  plain401(t, "[R0] no local flag", await call("GET", s.base + ORGS), s.log);
  if (language === "typescript") requestLine(t, "nothing configured: refused by the key guard", await logged(s, "GET", ORGS), 401, ANONYMOUS, "no key source");
  const kept = await call("GET", s.base + ORGS, { headers: { "x-request-id": "req-from-caller-1" } });
  t.assert("[R24] a request id the caller sent is kept and echoed", kept.requestId === "req-from-caller-1" && bodyRequestId(kept) === "req-from-caller-1", `${kept.requestId} ${kept.text.slice(0, 200)}`);

  // The same service on a developer's machine, then with a copied .env on Lambda.
  s = await boot({ APSO_LOCAL: "1" });
  const noSource = await call("GET", s.base + ORGS);
  t.assert("[R0] local: the 401 says no key source is configured and names APSO_API_KEY", noSource.status === 401 && /no API key source/.test(message(noSource)) && message(noSource).includes("APSO_API_KEY") && Boolean(bodyRequestId(noSource)), noSource.text.slice(0, 300));
  s = await boot({ APSO_LOCAL: "1", AWS_LAMBDA_FUNCTION_NAME: "copied-env" });
  plain401(t, "[R0] local flag on Lambda is ignored", await call("GET", s.base + ORGS), s.log);

  // A key in the environment (self-hosted). Two keys, so one can be rotated out.
  // The platform's variables are set too: the first match wins and they are not used.
  s = await boot({ APSO_API_KEY: `${OLD_KEY}, ${KEY}`, APSO_LOCAL: "1", ...PLATFORM });
  t.assert("[R14] start-up line: keys are checked against APSO_API_KEY", s.log().includes("[apso] API keys: checked against APSO_API_KEY (2 set)"), s.log().slice(-500));
  t.assert("[R25] the start-up log does not contain a key", !s.log().includes(KEY) && !s.log().includes(OLD_KEY));
  t.expect("[R1] /health is public", await call("GET", `${s.base}/health`), 200);
  const none = await call("GET", s.base + ORGS);
  t.assert("[R1] local: no credential is a 401 that names the x-api-key header", none.status === 401 && /No credential/.test(message(none)) && message(none).includes("x-api-key"), none.text.slice(0, 300));
  const wrong = await call("GET", s.base + ORGS, { headers: key("sk_smoke_nope") });
  t.assert("[R5] local: a wrong key is a 401 that says the key does not match APSO_API_KEY", wrong.status === 401 && /does not match/.test(message(wrong)) && message(wrong).includes("APSO_API_KEY"), wrong.text.slice(0, 300));
  t.assert("[R25] a refused key is not written to the log or the response", !s.log().includes("sk_smoke_nope") && !wrong.text.includes("sk_smoke_nope"));
  t.expect("[R5] a key that only shares a prefix is refused", await call("GET", s.base + ORGS, { headers: key(KEY.slice(0, -1)) }), 401);
  t.expect("[R5] the whole APSO_API_KEY value is not a key", await call("GET", s.base + ORGS, { headers: key(`${OLD_KEY}, ${KEY}`) }), 401);
  t.expect("[R14] a service token is not tried when APSO_API_KEY is the source", await call("GET", s.base + ORGS, { headers: serviceToken() }), 401);
  t.expect("[R14] the current key is accepted", await call("GET", s.base + ORGS, { headers: key(KEY) }), 200);
  t.expect("[R14] the previous key is accepted until it is removed", await call("GET", s.base + ORGS, { headers: key(OLD_KEY) }), 200);
  await serviceCaller(s.base, t, key(KEY));
  if (language === "typescript") await keyRequestLog(project, db, t, s);
  s = await boot({ APSO_API_KEY: KEY });
  plain401(t, "[R5] wrong key, no local flag", await call("GET", s.base + ORGS, { headers: key("sk_smoke_nope") }), s.log);
  t.expect("[R14] a key removed from APSO_API_KEY is refused after a restart", await call("GET", s.base + ORGS, { headers: key(OLD_KEY) }), 401);
  if (TWO_ADDRESSES) await internalOnly(s.base, t);

  // The platform's gateway token (hosted).
  s = await boot({ ...PLATFORM, APSO_LOCAL: "1" });
  await gateway401s(s, t);
  t.expect("[R0] platform mode, no credential and no sign-in", await call("GET", s.base + ORGS), 401);
  await serviceCaller(s.base, t, serviceToken());
  if (language === "typescript") {
    requestLine(t, "platform mode: a service token caller is a service with the platform's key id", await logged(s, "GET", ORGS, { headers: serviceToken() }), 200, { type: "service", keyId: "key_123" }, undefined);
    requestLine(t, "platform mode: x-api-key with no service token is refused by the key guard", await logged(s, "GET", ORGS, { headers: key(KEY) }), 401, ANONYMOUS, "no valid service token");
  }
  if (TWO_ADDRESSES) await internalSignIn(await boot({ ...PLATFORM, APSO_INTERNAL_AUTH_ISSUER: APSO_ISSUER }), t);
  return t.failures;
}

// ---------- MCP addresses (apsoai/cli#232; rule R29) ----------

const APSO_ISSUER = "https://app.apso.test";
const PRM = "/.well-known/oauth-protected-resource";
const mcpList = (url, headers = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
const mcpClient = async (url, headers) => {
  const client = new Client({ name: "auth-smoke-addresses", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return client;
};
/** The tools a caller lists at an MCP address and whether list_invoices answers; an error when it cannot connect. */
const mcpUse = (url, headers) =>
  mcpClient(url, headers).then(
    async (client) => ({ tools: (await client.listTools()).tools.length, listed: !(await client.callTool({ name: "list_invoices", arguments: {} })).isError }),
    (error) => ({ tools: 0, listed: false, error: String(error) })
  );

/** mcp with no auth block and APSO_API_KEY set: the internal address alone. */
async function internalOnly(base, t) {
  const none = await mcpList(`${base}/mcp/internal`);
  t.assert("[R29] no sign-in: /mcp/internal with no credential is a 401 that names no sign-in", none.status === 401 && !none.headers.get("www-authenticate"), `${none.status} ${none.headers.get("www-authenticate")}`);
  t.assert("[R29] no sign-in: /mcp/internal with a wrong key is a 401", (await mcpList(`${base}/mcp/internal`, key("sk_smoke_nope"))).status === 401);
  const used = await mcpUse(`${base}/mcp/internal`, key(KEY));
  t.assert("[R29] no sign-in: /mcp/internal lists tools and answers a tool call for a key caller", used.tools > 0 && used.listed, JSON.stringify(used));
  for (const [who, headers] of [["no credential", {}], ["a valid key", key(KEY)]])
    t.assert(`[R29] no sign-in: /mcp is not served (${who})`, (await mcpList(`${base}/mcp`, headers)).status === 404);
  for (const form of ["", "/mcp", "/mcp/internal"])
    t.expect(`[R29] no sign-in and no Apso issuer: no sign-in metadata at ${PRM}${form}`, await call("GET", `${base}${PRM}${form}`), 404);
}

/** Platform mode with APSO_INTERNAL_AUTH_ISSUER: the internal address points a client at Apso sign-in. */
async function internalSignIn(s, t) {
  const { base } = s;
  const metadataUrl = `${base}${PRM}/mcp/internal`;
  const none = await mcpList(`${base}/mcp/internal`);
  t.assert("[R29] Apso sign-in: /mcp/internal with no credential is a 401 that names its metadata", none.status === 401 && none.headers.get("www-authenticate") === `Bearer resource_metadata="${metadataUrl}"`, `${none.status} ${none.headers.get("www-authenticate")}`);
  // What the gateway forwards for a token it could not vouch for: the bearer and no service token.
  const stale = await mcpList(`${base}/mcp/internal`, { authorization: "Bearer opaque-apso-token" });
  t.assert("[R29] Apso sign-in: a bearer token with no service token is a 401 invalid_token", stale.status === 401 && (stale.headers.get("www-authenticate") ?? "").includes('error="invalid_token"'), `${stale.status} ${stale.headers.get("www-authenticate")}`);
  const metadata = await call("GET", metadataUrl);
  t.assert(
    "[R29] Apso sign-in: the internal metadata names the Apso issuer and the internal address",
    JSON.stringify(metadata.json) === JSON.stringify({ resource: `${base}/mcp/internal`, authorization_servers: [APSO_ISSUER], bearer_methods_supported: ["header"] }),
    metadata.text
  );
  t.expect("[R29] no sign-in: the root metadata form does not describe the internal address", await call("GET", `${base}${PRM}`), 404);
  for (const [who, sub] of [["an API key", "apikey:key_123"], ["an Apso user", "user:usr_42"]]) {
    const used = await mcpUse(`${base}/mcp/internal`, serviceToken({ sub }));
    t.assert(`[R29] /mcp/internal answers a service token for ${who}`, used.tools > 0 && used.listed, JSON.stringify(used));
  }
  t.expect("[R15,R29] a service token for an Apso user is a service caller on REST too", await call("GET", base + ORGS, { headers: serviceToken({ sub: "user:usr_42" }) }), 200);
  if (language === "typescript") requestLine(t, "platform mode: a service token for an Apso user is a service caller logged by user id", await logged(s, "GET", ORGS, { headers: serviceToken({ sub: "user:usr_42" }) }), 200, { type: "service", userId: "usr_42" }, undefined);
  t.assert("[R16,R29] /mcp/internal refuses a service token whose subject is neither a key nor a user", (await mcpList(`${base}/mcp/internal`, serviceToken({ sub: "user_1" }))).status === 401);
}

/** Sign-in and APSO_API_KEY: each address takes its own credential and no other. */
async function twoAddresses(base, t, member) {
  const refused = await mcpList(`${base}/mcp`, key(KEY));
  t.assert("[R29] /mcp refuses a valid key, with the sign-in challenge", refused.status === 401 && (refused.headers.get("www-authenticate") ?? "").includes(`resource_metadata="${base}${PRM}/mcp"`), `${refused.status} ${refused.headers.get("www-authenticate")}`);
  t.assert("[R29] /mcp/internal refuses a valid user token", (await mcpList(`${base}/mcp/internal`, member)).status === 401);
  // Invoices are for owners. A key sent next to a member's token must not turn the tool call into a key caller's.
  const both = await mcpUse(`${base}/mcp`, { ...member, ...key(KEY) });
  t.assert("[R29] /mcp: a key next to a member's token does not reach the route a tool calls", both.tools > 0 && !both.listed, JSON.stringify(both));
  const external = await call("GET", `${base}${PRM}/mcp`);
  const root = await call("GET", `${base}${PRM}`);
  t.assert("[R29] the external metadata is the same at its path and root forms and names /mcp", external.json?.resource === `${base}/mcp` && external.text === root.text, `${external.text} ${root.text}`);
  t.expect("[R29] no Apso issuer: no sign-in metadata for /mcp/internal", await call("GET", `${base}${PRM}/mcp/internal`), 404);
}

/** Platform mode: only a token the gateway signed for this service is accepted. */
async function gateway401s(s, t) {
  const now = Math.floor(Date.now() / 1000);
  const get = (headers) => call("GET", s.base + ORGS, { headers });
  t.assert("[R14] start-up line: keys are checked by the platform gateway", s.log().includes("[apso] API keys: checked by the platform gateway"), s.log().slice(-500));
  t.expect("[R15] a valid service token is accepted", await get(serviceToken()), 200);
  const bare = await get(key(KEY));
  t.assert("[R14] x-api-key with no service token is a 401 that names the gateway", bare.status === 401 && message(bare).includes("x-apso-service-token"), bare.text.slice(0, 300));
  t.expect("[R16] expired service token", await get(serviceToken({ exp: now - 5 })), 401);
  t.expect("[R16] service token issued for another service", await get(serviceToken({ aud: "svc_other" })), 401);
  t.expect("[R16] service token from another issuer", await get(serviceToken({ iss: "https://evil.example" })), 401);
  t.expect("[R16] service token with no expiry", await get(serviceToken({ exp: undefined, iat: undefined })), 401);
  t.expect("[R16] service token whose subject is not an API key", await get(serviceToken({ sub: "user_1" })), 401);
  const [h, p, sig] = serviceToken()["x-apso-service-token"].split(".");
  const changed = `${h}.${b64url({ ...JSON.parse(Buffer.from(p, "base64url")), aud: SERVICE_ID, sub: "apikey:other" })}.${sig}`;
  t.expect("[R16] service token changed after signing", await get({ "x-apso-service-token": changed }), 401);
  t.expect("[R17] service token signed by a key the gateway does not hold", await get(serviceToken({}, { key: notGateway.privateKey })), 401);
  t.expect("[R17] service token signed with the user sign-in key (RS256)", await get(serviceToken({}, { key: signing.privateKey, alg: "RS256", kid: "k1" })), 401);
  t.expect('[R17] service token with alg "none"', await get(serviceToken({}, { alg: "none" })), 401);
  t.expect("[R17] a garbage service token next to a key", await get({ ...key(KEY), "x-apso-service-token": "not.a.jwt" }), 401);
}

/** APSO_API_KEY set on a service that also has sign-in. */
async function keyNextToSignIn(base, t, user, member) {
  t.expect("[R14] a wrong key is refused even with a valid user token", await call("GET", base + ORGS, { headers: { ...user, ...key("sk_smoke_nope") } }), 401);
  t.expect("[R4] a valid user token with no key still signs in", await call("GET", base + ORGS, { headers: user }), 200);
  t.expect("[R1] no key and no token", await call("GET", base + ORGS), 401);
  await serviceCaller(base, t, key(KEY));

  // Invoices are limited to owners; a key caller has no role and is not limited.
  const INVOICES = route("Invoices");
  const invoice = await call("POST", base + INVOICES, { headers: key(KEY), body: { total: 5, organizationId: 1 } });
  if (t.expect("[R13] key caller creates an invoice", invoice, 200, 201)) {
    t.expect("[R13] key caller lists invoices without a role", await call("GET", base + INVOICES, { headers: key(KEY) }), 200);
    t.expect(`[R13] key caller reads invoices through a select embed`, await call("GET", `${base}${ORGS}?select=*,invoices(*)`, { headers: key(KEY) }), 200);
    t.expect("[R13] key caller deletes an invoice without a role", await call("DELETE", `${base}${INVOICES}/${invoice.json.id}`, { headers: key(KEY) }), 200, 204);
  }

  // The address a key caller uses follows the same rules.
  if (TWO_ADDRESSES) await twoAddresses(base, t, member);
  const rpc = (headers) =>
    fetch(`${base}${INTERNAL}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
  t.assert("[R22] mcp with a wrong key is a 401", (await rpc(key("sk_smoke_nope"))).status === 401);
  t.assert("[R14] mcp with a wrong key and a valid user token is a 401", (await rpc({ ...user, ...key("sk_smoke_nope") })).status === 401);
  const client = new Client({ name: "auth-smoke-key", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}${INTERNAL}`), { requestInit: { headers: key(KEY) } }));
    t.assert("[R22] mcp lists tools for a key caller", (await client.listTools()).tools.length > 0);
    const listed = await client.callTool({ name: "list_invoices", arguments: {} });
    t.assert("[R23] mcp tool call by a key caller gets the REST answer (no role needed)", !listed.isError, listed.content?.[0]?.text);
  } catch (e) {
    t.assert("[R22] mcp accepts a key caller", false, String(e));
  }
}

/** The platform's gateway token on a service that also has sign-in. */
async function gatewayNextToSignIn(base, t, user) {
  t.expect("[R18] platform mode, no key: a valid user token signs in", await call("GET", base + ORGS, { headers: user }), 200);
  t.expect("[R14] platform mode: x-api-key with no service token is refused even with a valid user token", await call("GET", base + ORGS, { headers: { ...user, ...key(KEY) } }), 401);
  t.expect("[R16] platform mode: a bad service token is refused even with a valid user token", await call("GET", base + ORGS, { headers: { ...user, ...serviceToken({ aud: "svc_other" }) } }), 401);
  t.expect("[R15] platform mode: a valid service token is a service caller", await call("GET", base + PROJECTS, { headers: serviceToken() }), 200);
  // Note is not an MCP tool; a service caller is never an agent (apsoai/cli#285).
  t.expect("[R32] a gateway service token reaches a route that is not a tool", await call("GET", base + route("Notes"), { headers: serviceToken() }), 200);
  t.expect("[R1] platform mode: no credential", await call("GET", base + ORGS), 401);
  if (TWO_ADDRESSES) {
    t.assert("[R29] platform mode: /mcp refuses a valid service token", (await mcpList(`${base}/mcp`, serviceToken())).status === 401);
    const used = await mcpUse(`${base}/mcp/internal`, serviceToken());
    t.assert("[R29] platform mode: /mcp/internal answers a valid service token", used.tools > 0 && used.listed, JSON.stringify(used));
    const [external, internal] = [await call("GET", `${base}${PRM}/mcp`), await call("GET", `${base}${PRM}/mcp/internal`)];
    t.assert(
      "[R29] sign-in and an Apso issuer: each address has its own metadata, with its own issuer",
      external.json?.resource === `${base}/mcp` && external.json.authorization_servers?.length === 1 && !external.json.authorization_servers.includes(APSO_ISSUER) &&
        JSON.stringify(internal.json) === JSON.stringify({ resource: `${base}/mcp/internal`, authorization_servers: [APSO_ISSUER], bearer_methods_supported: ["header"] }),
      `${external.text} ${internal.text}`
    );
  }
}

// ---------- auth entities (rule R28 in apsoai/cli#208) ----------

// Better Auth's tables as its adapter expects them, plus the membership
// entity. Users sign in with Better Auth's JWT (see the Better Auth section
// below); the stored sessions are rows only.
const uuid = { created_at: true, updated_at: true, primaryKeyType: "uuid" };
// Go's generator needs capitalised entity names; the tables are recognised in any case.
const T = Object.fromEntries(["account", "session", "verification"].map((n) => [n, language === "go" ? n[0].toUpperCase() + n.slice(1) : n]));
const SESSION_AUTH = {
  schema: {
    entities: [
      { name: "User", ...uuid, fields: [{ name: "email", type: "text", length: 255, is_email: true }, { name: "name", type: "text", nullable: true }] },
      { name: T.account, ...uuid, fields: [{ name: "providerId", type: "text", length: 50 }, { name: "accountId", type: "text", length: 255 }, { name: "password", type: "text", nullable: true }] },
      { name: T.session, ...uuid, fields: [{ name: "token", type: "text", length: 255, unique: true }, { name: "expiresAt", type: "timestamptz" }] },
      { name: T.verification, ...uuid, fields: [{ name: "identifier", type: "text", length: 255 }, { name: "value", type: "text", length: 255 }, { name: "expiresAt", type: "timestamptz" }] },
      { name: "Organization", ...uuid, fields: [{ name: "name", type: "text" }] },
      { name: "AccountUser", ...uuid, fields: [{ name: "role", type: "text" }] },
      { name: "Project", ...uuid, scopeBy: "organizationId", fields: [{ name: "title", type: "text" }] },
    ],
    relationships: [
      { from: T.account, to: "User", type: "ManyToOne" },
      { from: T.session, to: "User", type: "ManyToOne" },
      { from: "AccountUser", to: "User", type: "ManyToOne" },
      { from: "AccountUser", to: "Organization", type: "ManyToOne" },
      { from: "Organization", to: "Project", type: "OneToMany" },
      { from: "Project", to: "User", type: "ManyToOne" },
    ],
  },
  run: authEntitiesCase,
};

/** [R28] The auth entities answer a service caller only: not a signed-in user, a join or an MCP tool. */
async function authEntitiesCase(name, _p, boot, project) {
  const t = checker(name);
  const server = await boot({ APSO_API_KEY: KEY });
  // Routes are written the TypeScript way below; Python and Go serve them
  // under /api, and Go names the membership route account-users.
  const base = server.base + (language === "typescript" ? "" : "/api");
  const MEMBERSHIPS = language === "go" ? "/account-users" : "/accountusers";
  const expiresAt = new Date(Date.now() + 3600e3).toISOString();
  const seeded = {};
  for (const who of ["ana", "ben"]) {
    const made = {};
    const add = async (label, url, body) => {
      const res = await call("POST", base + url, { headers: key(KEY), body });
      t.expect(`[R28] key caller creates ${label} for ${who}`, res, 200, 201);
      made[url] = res.json?.id;
      return res.json?.id;
    };
    const userId = await add("a user", "/users", { email: `${who}@apso.test`, name: who });
    const organizationId = await add("an organization", "/organizations", { name: `${who} org` });
    await add("a membership", MEMBERSHIPS, { role: "member", userId, organizationId });
    await add("an account", "/accounts", { providerId: "credential", accountId: String(userId), password: `hash-of-${who}`, userId });
    await add("a session", "/sessions", { token: `session-of-${who}`, expiresAt, userId });
    await add("a verification", "/verifications", { identifier: `reset-password:${who}`, value: `reset-of-${who}`, expiresAt });
    await add("a project", "/projects", { title: `${who} project`, organizationId, userId });
    seeded[who] = { ...made, userId, organizationId };
  }
  const issuer = await betterAuthIssuer();
  const anaUser = await issuer.user("ana@apso.test", seeded.ana.organizationId);
  const ana = { authorization: `Bearer ${anaUser.token}` };
  const ben = { authorization: `Bearer ${(await issuer.user("ben@apso.test", seeded.ben.organizationId)).token}` };
  const SECRETS = ["session-of-", "hash-of-", "reset-of-", "@apso.test"];

  const own = await call("GET", `${base}/projects`, { headers: ana });
  t.assert("[R6] Better Auth's token signs the user in to its own tenant", own.status === 200 && rows(own.json).length === 1 && rows(own.json)[0].title === "ana project", `${own.status} ${own.text.slice(0, 200)}`);

  const bodies = {
    "/users": { email: "eve@apso.test" },
    "/accounts": { providerId: "credential", accountId: "x", password: "chosen", userId: seeded.ben.userId },
    "/sessions": { token: "forged", expiresAt, userId: seeded.ben.userId },
    "/verifications": { identifier: "reset-password:ben", value: "known", expiresAt },
    [MEMBERSHIPS]: { role: "owner", userId: seeded.ana.userId, organizationId: seeded.ben.organizationId },
  };
  for (const [url, body] of Object.entries(bodies)) {
    const theirs = `${base}${url}/${seeded.ben[url]}`;
    const mine = `${base}${url}/${seeded.ana[url]}`;
    t.expect(`[R28] user cannot list ${url}`, await call("GET", base + url, { headers: ana }), 403);
    t.expect(`[R28] user cannot read another user's row in ${url}`, await call("GET", theirs, { headers: ana }), 403);
    t.expect(`[R28] user cannot read its own row in ${url}`, await call("GET", mine, { headers: ana }), 403);
    t.expect(`[R28] user cannot create in ${url}`, await call("POST", base + url, { headers: ana, body }), 403);
    // Go services have no bulk route.
    if (language !== "go") t.expect(`[R28] user cannot create in bulk in ${url}`, await call("POST", `${base}${url}/bulk`, { headers: ana, body: language === "python" ? [body] : { bulk: [body] } }), 403);
    t.expect(`[R28] user cannot update its own row in ${url}`, await call("PATCH", mine, { headers: ana, body }), 403);
    t.expect(`[R28] user cannot replace another user's row in ${url}`, await call("PUT", theirs, { headers: ana, body }), 403);
    t.expect(`[R28] user cannot delete another user's row in ${url}`, await call("DELETE", theirs, { headers: ana }), 403);
    t.expect(`[R28] no credential on ${url}`, await call("GET", base + url), 401);
  }
  if (language === "typescript") requestLine(t, "a signed-in user on an auth entity's route is refused by the key guard", await logged(server, "GET", "/users", { headers: ana }), 403, { type: "user", userId: anaUser.id, tenantId: String(seeded.ana.organizationId) }, "auth entity, service callers only");
  t.expect("[R28] a refused request changed nothing: the other user still signs in", await call("GET", `${base}/projects`, { headers: ben }), 200);
  const still = await call("GET", `${base}/projects`, { headers: ana });
  t.assert("[R28] a refused request changed nothing: the user is still in its own tenant", rows(still.json).length === 1 && rows(still.json)[0].title === "ana project", still.text.slice(0, 200));

  // No route of another entity loads an auth entity through a select embed.
  const postgrest = { ...ana, "x-crud-dialect": "postgrest" };
  const embed = (label, res) =>
    t.assert(label, res.status === 400 && res.text.includes("cannot be embedded here") && !SECRETS.some((secret) => res.text.includes(secret)), `${res.status} ${res.text.slice(0, 300)}`);
  embed("[R28] user: a select embed from organizations loads no membership, user, account or session", await call("GET", `${base}/organizations?select=name,accountUsers(role,user(email,accounts(password),sessions(token)))`, { headers: postgrest }));
  embed("[R28] user: a select embed from projects loads no user", await call("GET", `${base}/projects?select=title,user(email,accounts(password))`, { headers: postgrest }));
  // Organization has no tenant scope and Project has one, so the relation rule
  // refuses the load before either entity's rows are read.
  t.expect("[R7,R28] user: a select embed from organizations through projects to a user is refused", await call("GET", `${base}/organizations?select=*,projects(*,user(*))`, { headers: postgrest }), 403);
  // Either the filter is refused or matches nothing, or it is ignored: then the
  // answer is the same whether or not a user has that email.
  const byEmail = (email) => call("GET", `${base}/projects?select=*,user!inner(*)&user.email=eq.${email}`, { headers: ana });
  const [oracle, control] = [await byEmail("ana@apso.test"), await byEmail("nobody@apso.test")];
  t.assert("[R28] user: a filter on an auth entity's column through a relation tells nothing", oracle.status !== 200 || rows(oracle.json).length === 0 || oracle.text === control.text, `${oracle.status} ${oracle.text.slice(0, 200)}`);

  // The service caller (the Better Auth adapter on the app's server) is not limited.
  for (const url of Object.keys(bodies)) {
    const list = await call("GET", `${base}${url}?limit=100`, { headers: key(KEY) });
    t.assert(`[R28] key caller lists ${url}`, list.status === 200 && rows(list.json).length === 2, `${list.status} ${list.text.slice(0, 200)}`);
  }
  const joined = await call("GET", `${base}/sessions?select=*,user(*)&limit=100`, { headers: key(KEY) });
  t.assert("[R28] key caller joins one auth entity to another", joined.status === 200 && rows(joined.json).every((row) => row.user?.email), `${joined.status} ${joined.text.slice(0, 200)}`);
  t.expect("[R28] key caller updates an account", await call("PATCH", `${base}/accounts/${seeded.ben["/accounts"]}`, { headers: key(KEY), body: { password: "hash-of-ben-2" } }), 200);
  t.expect("[R28] key caller deletes a session", await call("DELETE", `${base}/sessions/${seeded.ben["/sessions"]}`, { headers: key(KEY) }), 200, 204);
  t.expect("[R1] a stored session's token is not a credential", await call("GET", `${base}/projects`, { headers: { authorization: "Bearer session-of-ana" } }), 401);

  // MCP: generate refuses to make an auth entity's routes tools. Last, because
  // it leaves the project half generated; the next case generates it again.
  for (const entity of ["User", T.account, T.session, T.verification, "AccountUser"]) {
    const rcPath = path.join(project, ".apsorc");
    const rc = JSON.parse(fs.readFileSync(rcPath, "utf8"));
    fs.writeFileSync(rcPath, JSON.stringify({ ...rc, entities: rc.entities.map((e) => (e.name === entity ? { ...e, mcp: ["read"] } : e)) }, null, 2));
    const out = spawnSync(CLI, ["generate", "--language", language], { cwd: project, encoding: "utf8" });
    fs.writeFileSync(rcPath, JSON.stringify(rc, null, 2));
    t.assert(`[R28] generate refuses mcp on ${entity}`, out.status !== 0 && /auth entity/.test(out.stdout + out.stderr), `exit ${out.status} ${(out.stdout + out.stderr).slice(-300)}`);
  }
  return t.failures;
}

async function oauthScopesCase(name, provider, boot) {
  const t = checker(name);
  const { base } = await boot({ APSO_API_KEY: KEY });
  const token = (role, scope, agent = true) => ({
    authorization: `Bearer ${mint({
      ...provider.claims("1"),
      app_metadata: { org_id: "1", roles: [role] },
      ...(agent ? { aud: `${base}/mcp` } : {}),
      scope,
    }, provider.signWith)}`,
  });
  const invoices = base + route("Invoices");
  const readInvoices = (role, scope, agent) => call("GET", invoices, { headers: token(role, scope, agent) });
  if (!provider.auth.scopes) {
    t.expect("[R34] an agent with permission reads without a scope when auth.scopes is off", await readInvoices("owner"), 200);
    return t.failures;
  }

  t.expect("[R34] an agent with permission and the exact scope reads invoices", await readInvoices("owner", "openid invoice:read"), 200);
  for (const scope of [undefined, "invoice:readonly"]) {
    const refused = await readInvoices("owner", scope);
    t.assert("[R34] an agent without the exact scope gets 403 and the name of the required scope",
      refused.status === 403 && refused.json?.error === "insufficient_scope" && refused.json?.scope === "invoice:read",
      refused.text);
  }
  const noPermission = await readInvoices("member", "invoice:read");
  t.assert("[R34] a scope does not supply a permission",
    noPermission.status === 403 && noPermission.json?.message === "Missing permission invoice:read", noPermission.text);
  t.expect("[R34] an ordinary signed-in caller does not need an OAuth scope", await readInvoices("owner", undefined, false), 200);
  t.expect("[R34] a service caller does not need an OAuth scope", await call("GET", invoices, { headers: key(KEY) }), 200);

  const projects = base + route("Projects");
  t.expect("[R34] an opted-in operation open to signed-in users accepts its scope",
    await call("GET", projects, { headers: token("owner", "project:read") }), 200);
  const openRefused = await call("GET", projects, { headers: token("owner", "invoice:read") });
  t.assert("[R34] an open operation still requires its own scope on an agent request",
    openRefused.status === 403 && openRefused.json?.scope === "project:read", openRefused.text);

  const client = await access.connectMcp(base, token("owner", "openid", false));
  const refusedTool = await client.callTool("list_invoices", {});
  t.assert("[R34] an MCP tool reports a missing scope for a token with an ordinary audience",
    refusedTool.error?.includes("insufficient_scope") && refusedTool.error.includes("invoice:read"),
    refusedTool.error);
  const allowedClient = await access.connectMcp(base, token("owner", "invoice:read", false));
  const allowedTool = await allowedClient.callTool("list_invoices", {});
  t.assert("[R34] an MCP tool accepts a scope when the user has the permission",
    Array.isArray(allowedTool.json), allowedTool.error);

  const expectedScopes = ["invoice:create", "invoice:delete", "invoice:read", "invoice:update",
    "organization:read", "project:read", "ticket:read"];
  const metadata = await call("GET", `${base}/.well-known/oauth-protected-resource/mcp`);
  t.assert("[R35] MCP metadata lists only the opted-in scopes", metadata.status === 200 &&
    JSON.stringify(metadata.json?.scopes_supported) === JSON.stringify(expectedScopes), metadata.text);
  const anonymous = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const challenge = anonymous.headers.get("www-authenticate") ?? "";
  const scopes = /(?:^|[, ])scope="([^"]*)"/.exec(challenge)?.[1];
  t.assert("[R35] the sign-in challenge lists only the opted-in scopes",
    anonymous.status === 401 && scopes === expectedScopes.join(" "), challenge);
  return t.failures;
}

// ---------- main ----------

const jwks = http.createServer((req, res) => {
  if (req.url === "/platform/jwks.json") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(GATEWAY_JWKS));
  } else if (req.url.endsWith("/.well-known/jwks.json") || req.url.endsWith("/api/auth/jwks")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(JWKS));
  } else {
    res.writeHead(404).end();
  }
});
const jwksPort = await freePort();
await new Promise((r) => jwks.listen(jwksPort, "127.0.0.1", r));
PLATFORM = {
  APSO_SERVICE_TOKEN_JWKS_URL: `http://127.0.0.1:${jwksPort}/platform/jwks.json`,
  APSO_SERVICE_TOKEN_ISSUER: "https://gateway.apso.test",
  APSO_SERVICE_ID: SERVICE_ID,
};
// "no-auth" is a service generated with no auth block at all.
const cases = { "no-auth": {}, ...providers(`http://127.0.0.1:${jwksPort}`) };
cases["postgrest-access"] = { ...cases.jwt, run: postgrestAccessCase };
if (language === "typescript") {
  cases["oauth-scopes"] = { ...cases.jwt, auth: { ...cases.jwt.auth, scopes: true }, run: oauthScopesCase };
  cases["oauth-scopes-off"] = { ...cases.jwt, run: oauthScopesCase };
  cases["scoped-repository"] = { ...cases.jwt, run: scopedRepositoryCase };
}
if (language === "python") {
  cases["custom-scope"] = { ...cases.jwt, run: pythonCustomScopeCase };
  const auth = cases.jwt.auth;
  cases["postgrest-only"] = {
    ...cases.jwt,
    schema: {
      query: { dialects: ["nestjsx", "postgrest"] },
      entities: entities(auth).map((entity) => {
        if (entity.name === "Organization") return { ...entity, permissions: { read: ["owner"] } };
        if (entity.name === "Project") return { ...entity, fields: [...entity.fields, { name: "page", type: "integer", nullable: true }] };
        return entity;
      }),
      relationships: relationships(auth),
    },
    run: pythonPostgrestOnlyCase,
  };
}

// Multiple sign-in providers are refused at generate time (R27; apsoai/cli#405).

// ---------- Better Auth (apsoai/cli#204) ----------
// The better-auth provider verifies the JWTs a Better Auth server issues. The
// tokens here come from a real one (scripts/better-auth-issuer.mjs, with
// better-auth installed into the work folder): users sign up, get an active
// organization and fetch the JWT plugin's token over HTTP, and an MCP client's
// access token comes from the OAuth provider's authorization code flow. Only
// the tokens Better Auth will not issue (expired, another issuer or audience,
// an access token without azp) are signed here, with that server's own key.
const BETTER_AUTH_VERSION = "1.7.21";
const BETTER_AUTH_ORIGIN = `http://127.0.0.1:${await freePort()}`;
const BETTER_AUTH = { provider: "better-auth", url: `${BETTER_AUTH_ORIGIN}/api/auth` };
// Fixed, so the Better Auth server can register it before the service has a port.
const MCP_RESOURCE = "https://api.smoke.test/mcp";
const OTHER_RESOURCE = "https://other.smoke.test/mcp";
// A resource every language's service accepts: the provider's default audience.
const API_RESOURCE = BETTER_AUTH_ORIGIN;
let betterAuthServer;

/** Start the Better Auth server once per run; returns what the cases need from it. */
async function betterAuthIssuer() {
  const api = BETTER_AUTH.url;
  const json = { "content-type": "application/json", origin: BETTER_AUTH_ORIGIN };
  const post = async (url, body, headers = {}) => {
    const res = await fetch(url, { method: "POST", headers: { ...json, ...headers }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`Better Auth: POST ${url} answered ${res.status} ${(await res.text()).slice(0, 300)}`);
    return res;
  };
  if (!betterAuthServer) {
    const dir = path.join(work, "better-auth");
    // With AUTH_SMOKE_PROJECT the work folder is reused, and Better Auth is already installed in it.
    const installed = fs.existsSync(path.join(dir, "node_modules"));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ private: true, type: "module" }));
    fs.copyFileSync(path.join(path.dirname(CLI), "..", "scripts", "better-auth-issuer.mjs"), path.join(dir, "issuer.mjs"));
    if (!installed) sh("npm", ["install", "--no-audit", "--no-fund", `better-auth@${BETTER_AUTH_VERSION}`, `@better-auth/oauth-provider@${BETTER_AUTH_VERSION}`], { cwd: dir });
    betterAuthServer = spawn(process.execPath, ["issuer.mjs"], {
      cwd: dir,
      env: { ...process.env, PORT: new URL(BETTER_AUTH_ORIGIN).port, RESOURCES: `${MCP_RESOURCE},${OTHER_RESOURCE},${API_RESOURCE}` },
      stdio: ["ignore", "pipe", "inherit"],
    });
    await new Promise((resolve, reject) => {
      betterAuthServer.stdout.once("data", resolve);
      betterAuthServer.once("exit", (code) => reject(new Error(`the Better Auth server exited with ${code}`)));
    });
  }
  const member = (userId, org, role = "member") => post(`${BETTER_AUTH_ORIGIN}/smoke/member`, { userId, organizationId: String(org), role });
  const removeMember = (userId, org) => post(`${BETTER_AUTH_ORIGIN}/smoke/remove-member`, { userId, organizationId: String(org) });
  /** organization.setActive as the user; answers the status (403 for an organization they are not in). */
  const setActive = async (cookie, org) =>
    (await fetch(`${api}/organization/set-active`, { method: "POST", headers: { ...json, cookie }, body: JSON.stringify({ organizationId: String(org) }) })).status;
  /** Sign a user up; with `org`, make them a member of it and (unless `active` is false) set it active. */
  const user = async (name, org, role = "member", active = true) => {
    const email = `${crypto.randomUUID()}-${name}`;
    const signUp = await post(`${api}/sign-up/email`, { email, password: "smoke-password-1", name: email.split("@")[0] });
    const cookie = signUp.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const { token: sessionToken, user: row } = await signUp.json();
    if (org !== undefined) {
      await member(row.id, org, role);
      if (active) await post(`${api}/organization/set-active`, { organizationId: String(org) }, { cookie });
    }
    // What the app's front end does: GET /api/auth/token with the session.
    const res = await fetch(`${api}/token`, { headers: { cookie } });
    return { id: row.id, cookie, sessionToken, token: (await res.json()).token };
  };
  const redirect_uri = "https://client.smoke.test/callback";
  const tokenEndpoint = async (params) =>
    (await fetch(`${api}/oauth2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) })).json();
  /**
   * An OAuth client's grant for `resource` as the signed-in user: authorization
   * code with PKCE, no browser. Better Auth answers each step with the next
   * URL: its organization page (answered with `choose`: an organization to set
   * active, or null to continue without choosing), its consent page (`consent`:
   * extra fields to submit with the acceptance), or the client's callback with
   * the code. `extra` adds parameters to the authorization request. Returns the
   * pages passed in `steps`, and the tokens when a code was issued.
   */
  const grant = async (cookie, resource, { extra = {}, choose, consent } = {}) => {
    const client = await (await post(`${BETTER_AUTH_ORIGIN}/smoke/client`, { cookie, resources: [resource], skip_consent: !consent })).json();
    const verifier = crypto.randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri,
      scope: "openid offline_access",
      state: "smoke",
      code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource,
      ...extra,
    });
    // A browser gets a 302; a fetch client gets the same URL in a JSON body.
    const next = async (res) => res.headers.get("location") ?? (await res.json().catch(() => ({}))).url ?? "";
    const signedQuery = (location) => location.slice(location.indexOf("?") + 1);
    const steps = [];
    let location = await next(await fetch(`${api}/oauth2/authorize?${query}`, { headers: { cookie }, redirect: "manual" }));
    if (location.startsWith("/select-organization")) {
      steps.push("select-organization");
      if (choose === undefined) return { steps };
      if (choose !== null) await post(`${api}/organization/set-active`, { organizationId: String(choose) }, { cookie });
      location = await next(await post(`${api}/oauth2/continue`, { postLogin: true, oauth_query: signedQuery(location) }, { cookie }));
      if (location.startsWith("/select-organization")) return { steps: [...steps, "select-organization"] };
    }
    if (location.startsWith("/consent")) {
      steps.push("consent");
      location = await next(await post(`${api}/oauth2/consent`, { accept: true, oauth_query: signedQuery(location), ...consent }, { cookie }));
    }
    const code = new URL(location, BETTER_AUTH_ORIGIN).searchParams.get("code");
    if (!code) throw new Error(`Better Auth: no authorization code: ${location}`);
    const tokens = await tokenEndpoint({ grant_type: "authorization_code", code, redirect_uri, client_id: client.client_id, code_verifier: verifier, resource });
    if (!tokens.access_token) throw new Error(`Better Auth: no access token: ${JSON.stringify(tokens).slice(0, 300)}`);
    return { steps, client_id: client.client_id, resource, ...tokens };
  };
  /** A new access token from the grant's refresh token. */
  const refresh = async (g) => {
    const tokens = await tokenEndpoint({ grant_type: "refresh_token", refresh_token: g.refresh_token, client_id: g.client_id, resource: g.resource });
    if (!tokens.access_token) throw new Error(`Better Auth: refresh failed: ${JSON.stringify(tokens).slice(0, 300)}`);
    g.refresh_token = tokens.refresh_token ?? g.refresh_token;
    return tokens.access_token;
  };
  const accessToken = async (cookie, resource) => (await grant(cookie, resource)).access_token;
  /** POST /oauth2/consent with the signed query changed; answers the status. */
  const consentWithAlteredQuery = async (cookie, resource) => {
    const client = await (await post(`${BETTER_AUTH_ORIGIN}/smoke/client`, { cookie, resources: [resource], skip_consent: false })).json();
    const query = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri, scope: "openid", state: "smoke", code_challenge: "x".repeat(43), code_challenge_method: "S256", resource });
    const res = await fetch(`${api}/oauth2/authorize?${query}`, { headers: { cookie }, redirect: "manual" });
    const location = res.headers.get("location") ?? (await res.json().catch(() => ({}))).url ?? "";
    const altered = location.slice(location.indexOf("?") + 1).replace("state=smoke", "state=smoke&reference_id=3");
    return (await fetch(`${api}/oauth2/consent`, { method: "POST", headers: { ...json, cookie }, body: JSON.stringify({ accept: true, oauth_query: altered }) })).status;
  };
  /** Any payload, signed with the Better Auth server's own key. */
  const sign = async (payload, header) => (await (await post(`${BETTER_AUTH_ORIGIN}/smoke/sign`, { payload, header })).json()).token;
  return { user, member, removeMember, setActive, grant, refresh, accessToken, consentWithAlteredQuery, sign };
}

const decode = (token) => token.split(".").slice(0, 2).map((part) => JSON.parse(Buffer.from(part, "base64url")));

/**
 * The tenant in an OAuth access token. The Better Auth server binds the user's
 * organization to the grant (postLogin.consentReferenceId) and writes it, with
 * that membership's roles, into every access token after reading the
 * membership again (customAccessTokenClaims). The tokens are for a resource
 * every language's service accepts, so the service's scope is checked too.
 */
async function accessTokenTenant(base, t, issuer, asOrg1) {
  const bearer = (token) => ({ authorization: `Bearer ${token}` });
  const tenant = (token) => decode(token)[1].activeOrganizationId;
  const roles = (token) => JSON.stringify(decode(token)[1].roles);
  // Organization 3 exists and mia is not in it.
  await issuer.user("zed@apso.test", "3", "owner");
  // mia: owner in organization 1, member in organization 2, none active.
  const mia = await issuer.user("mia@apso.test", "1", "owner", false);
  await issuer.member(mia.id, "2", "member");

  const undecided = await issuer.grant(mia.cookie, API_RESOURCE);
  t.assert("[R6] access token: a user with several organizations is sent to choose one, and no code is issued", JSON.stringify(undecided.steps) === '["select-organization"]' && !undecided.access_token, JSON.stringify(undecided.steps));
  const skipped = await issuer.grant(mia.cookie, API_RESOURCE, { choose: null });
  t.assert("[R6] access token: continuing without choosing issues no code", !skipped.access_token && skipped.steps.length === 2, JSON.stringify(skipped.steps));
  t.assert("[R6] access token: the user cannot choose an organization they are not a member of", (await issuer.setActive(mia.cookie, "3")) === 403);

  const chosen = await issuer.grant(mia.cookie, API_RESOURCE, { choose: "2" });
  t.assert("[R6] access token: carries the chosen organization as the tenant", tenant(chosen.access_token) === "2", JSON.stringify(decode(chosen.access_token)[1]));
  t.assert("[R6] access token: roles are that organization's membership, not another's", roles(chosen.access_token) === '["member"]', roles(chosen.access_token));

  // The service scopes by it exactly as for the front end's token.
  const theirs = await call("POST", base + PROJECTS, { headers: asOrg1, body: { title: "Org 1 only" } });
  const mine = await call("POST", base + PROJECTS, { headers: bearer(chosen.access_token), body: { title: "From an OAuth client", organizationId: 1 } });
  if (t.expect("[R6] access token: creates a project", mine, 200, 201) && t.expect("[R6] front end token: creates a project in organization 1", theirs, 200, 201)) {
    t.assert("[R8] access token: the project is stored under the token's tenant, whatever the body says", String(mine.json?.organizationId) === "2", `organizationId=${mine.json?.organizationId}`);
    const list = await call("GET", base + PROJECTS, { headers: bearer(chosen.access_token) });
    const ids = rows(list.json).map((row) => row.id);
    t.assert("[R6] access token: lists its tenant's rows and not another tenant's", list.status === 200 && ids.includes(mine.json.id) && !ids.includes(theirs.json.id), list.text.slice(0, 200));
    t.expect("[R6] access token: cannot read another tenant's row", await call("GET", `${base}${PROJECTS}/${theirs.json.id}`, { headers: bearer(chosen.access_token) }), 403, 404);
  }

  // The client cannot name the organization: not in the authorization request, not in the consent submission.
  const named = { reference_id: "3", referenceId: "3", organizationId: "3", organization_id: "3", activeOrganizationId: "3", consent_reference_id: "3" };
  const tampered = await issuer.grant(mia.cookie, API_RESOURCE, { extra: named, choose: "2" });
  t.assert("[R6] access token: organization parameters added to the authorization request are ignored", tenant(tampered.access_token) === "2", String(tenant(tampered.access_token)));
  const consented = await issuer.grant(mia.cookie, API_RESOURCE, { choose: "2", consent: named });
  t.assert("[R6] access token: organization fields added to the consent submission are ignored", consented.steps.includes("consent") && tenant(consented.access_token) === "2", `${consented.steps} ${tenant(consented.access_token)}`);
  t.assert("[R6] access token: a consent submission with the signed request changed is refused", (await issuer.consentWithAlteredQuery(mia.cookie, API_RESOURCE)) === 400);

  // Refresh keeps the organization while the user is a member, and loses it when they are removed.
  const refreshed = await issuer.refresh(chosen);
  t.assert("[R6] access token: a refreshed token carries the same tenant and roles", tenant(refreshed) === "2" && roles(refreshed) === '["member"]', JSON.stringify(decode(refreshed)[1]));
  await issuer.removeMember(mia.id, "2");
  const after = await issuer.refresh(chosen);
  t.assert("[R9] access token: after the user is removed from the organization, a refreshed token has no tenant and no roles", !("activeOrganizationId" in decode(after)[1]) && !("roles" in decode(after)[1]), JSON.stringify(decode(after)[1]));
  t.expect("[R9] access token: with no tenant claim the service answers the no-tenant 403", await call("GET", base + PROJECTS, { headers: bearer(after) }), 403);
  // Her session still names organization 2 as active; a new grant does not get it.
  const stale = await issuer.grant(mia.cookie, API_RESOURCE);
  t.assert("[R6] access token: a new grant after removal falls back to the one organization left, not the removed one", tenant(stale.access_token) === "1" && roles(stale.access_token) === '["owner"]', JSON.stringify(decode(stale.access_token)[1]));

  // One membership and nothing chosen: that organization. No membership: no tenant.
  const uno = await issuer.user("uno@apso.test", "2", "member", false);
  const only = await issuer.grant(uno.cookie, API_RESOURCE);
  t.assert("[R6] access token: a user with exactly one organization gets it without choosing", only.steps.length === 0 && tenant(only.access_token) === "2", `${only.steps} ${tenant(only.access_token)}`);
  const nobody = await issuer.user("ora@apso.test");
  const none = await issuer.grant(nobody.cookie, API_RESOURCE);
  t.assert("[R9] access token: a user with no organization gets a token with no tenant claim", !("activeOrganizationId" in decode(none.access_token)[1]));
  t.expect("[R9] access token: and the service answers the no-tenant 403", await call("GET", base + PROJECTS, { headers: bearer(none.access_token) }), 403);
}

cases["better-auth"] = {
  auth: BETTER_AUTH,
  run: async (name, _p, boot) => {
    const t = checker(name);
    const issuer = await betterAuthIssuer();
    const { base } = await boot({ MCP_RESOURCE_URL: MCP_RESOURCE });
    const bearer = (token) => ({ authorization: `Bearer ${token}` });
    const get = (headers, url = ORGS) => call("GET", base + url, { headers });
    // The fresh database numbers the two organizations the checks create 1 and 2.
    const users = {
      1: await issuer.user("ana@apso.test", "1", "owner"),
      2: await issuer.user("ben@apso.test", "2"),
      none: await issuer.user("nat@apso.test"),
      support: await issuer.user("sam@apso.test", "2", "support"),
    };
    const ana = users[1];
    const [header, claims] = decode(ana.token);
    t.assert(
      "[R2] Better Auth's JWT plugin token: EdDSA, iss and aud are its origin, tenant and roles under the default claim names",
      header.alg === "EdDSA" && claims.iss === BETTER_AUTH_ORIGIN && claims.aud === BETTER_AUTH_ORIGIN && claims.sub === ana.id && claims.activeOrganizationId === "1" && JSON.stringify(claims.roles) === '["owner"]',
      JSON.stringify({ header, claims })
    );
    t.assert("[R9] a user with no active organization gets a token with no tenant claim", !("activeOrganizationId" in decode(users.none.token)[1]));

    t.expect("[R2] the JWT plugin's token is accepted", await get(bearer(ana.token)), 200);
    t.expect("[R1] a session cookie is refused", await get({ cookie: ana.cookie }), 401);
    t.expect("[R1] a session token as the bearer token is refused", await get(bearer(ana.sessionToken)), 401);
    t.expect("[R1] the signed session cookie value as the bearer token is refused", await get(bearer(decodeURIComponent(ana.cookie.split("=")[1]))), 401);
    const now = Math.floor(Date.now() / 1000);
    t.expect("[R2] expired (signed with Better Auth's key)", await get(bearer(await issuer.sign({ ...claims, iat: now - 1000, exp: now - 60 }))), 401);
    t.expect("[R2] wrong issuer (signed with Better Auth's key)", await get(bearer(await issuer.sign({ ...claims, exp: now + 600, iss: "https://evil.example" }))), 401);
    t.expect("[R2] wrong audience (signed with Better Auth's key)", await get(bearer(await issuer.sign({ ...claims, exp: now + 600, aud: "https://other.example" }))), 401);
    t.expect("[R2] Better Auth's claims and key id, signed by another key", await get(bearer(mint({ ...claims, exp: now + 600 }, { alg: "EdDSA", key: edImpostor.privateKey, kid: header.kid }))), 401);
    t.expect("[R2] the same payload re-signed with Better Auth's key is accepted, so the refusals above are for their reason", await get(bearer(await issuer.sign({ ...claims, exp: now + 600 }))), 200);

    // Tenant scope from the activeOrganizationId claim; no claim is a 403.
    const as = (org) => bearer(users[org ?? "none"].token);
    await crudAndScope(base, t, as, as, bearer(users.none.token), () => bearer(users.support.token));

    // OAuth access tokens (at+jwt), as an MCP client gets them.
    const forMcp = await issuer.accessToken(ana.cookie, MCP_RESOURCE);
    const [atHeader, atClaims] = decode(forMcp);
    t.assert(
      "[R2] Better Auth's OAuth access token: at+jwt, iss is the base URL, aud holds the resource, azp and the tenant are set",
      atHeader.typ === "at+jwt" && atClaims.iss === BETTER_AUTH.url && [atClaims.aud].flat().includes(MCP_RESOURCE) && typeof atClaims.azp === "string" && atClaims.sub === ana.id && atClaims.activeOrganizationId === "1",
      JSON.stringify({ atHeader, atClaims })
    );
    await accessTokenTenant(base, t, issuer, bearer(ana.token));

    t.expect("[R2] an access token issued for the MCP URL is accepted", await get(bearer(forMcp)), 200);
    // Project opts in only read tools, so the agent's token cannot create one (apsoai/cli#285). TypeScript only: Python and Go are pending.
    if (language === "typescript") {
      const refused = await call("POST", base + PROJECTS, { headers: bearer(forMcp), body: { title: "From an MCP client", organizationId: 2 } });
      t.assert("[R31] an access token for the MCP URL is refused on POST /projects, which is not a tool", refused.status === 403 && /not an MCP tool/.test(refused.text), `${refused.status} ${refused.text.slice(0, 200)}`);
    }
    await call("POST", base + PROJECTS, { headers: bearer(ana.token), body: { title: "For the MCP client" } });
    const mine = await call("GET", base + PROJECTS, { headers: bearer(forMcp) });
    const listed = rows(mine.json);
    t.assert("[R8] it is scoped to the tenant in its claim", mine.status === 200 && listed.length > 0 && listed.every((r) => String(r.organizationId) === "1"), mine.text.slice(0, 200));
    t.expect("[R2] an access token issued for another resource is refused", await get(bearer(await issuer.accessToken(ana.cookie, OTHER_RESOURCE))), 401);
    const at = { typ: "at+jwt" };
    t.expect("[R2] an access token without azp is refused (signed with Better Auth's key)", await get(bearer(await issuer.sign({ ...atClaims, azp: undefined }, at))), 401);
    t.expect("[R2] the same access token payload with azp is accepted", await get(bearer(await issuer.sign(atClaims, at))), 200);
    t.expect("[R2] a token for the MCP URL that is not an access token is refused (signed with Better Auth's key)", await get(bearer(await issuer.sign(atClaims))), 401);

    const rpc = (headers = {}) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    const metadataUrl = /resource_metadata="([^"]+)"/.exec((await rpc()).headers.get("www-authenticate") ?? "")?.[1];
    // The metadata URL is on the public host in MCP_RESOURCE_URL; ask this server for its path.
    const metadata = metadataUrl ? await call("GET", base + new URL(metadataUrl).pathname) : { json: undefined, text: "no metadata URL in the 401" };
    t.assert("[R22] mcp sign-in metadata lists Better Auth's base URL as the authorization server", JSON.stringify(metadata.json?.authorization_servers) === JSON.stringify([BETTER_AUTH.url]), metadata.text);
    const client = new Client({ name: "auth-smoke-better-auth", version: "1" });
    const tools = await client
      .connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: bearer(forMcp) } }))
      .then(() => client.listTools())
      .then((r) => r.tools.length, () => 0);
    t.assert("[R22] mcp lists tools for the access token", tools > 0);
    t.assert("[R22] mcp refuses a session token", (await rpc(bearer(ana.sessionToken))).status === 401);
    return t.failures;
  },
};
// The auth entities case above, on the same provider.
if (language === "typescript") cases["agent-roles"] = { ...cases.jwt, run: agentRoleCase };
cases["auth-entities"] = { ...SESSION_AUTH, auth: BETTER_AUTH };

// ---------- Python GraphQL (apsoai/cli#317) ----------
// A Python service generated with "apiType": "graphql" serves POST /api/graphql
// next to its REST routes. Each GraphQL operation meets the same sign-in,
// permission and tenant rules as the REST route for it. The cases name the
// scenarios of features/317.feature.
const GRAPHQL_SCHEMA = {
  apiType: "graphql",
  entities: [
    { name: "Organization", created_at: true, updated_at: true, fields: [{ name: "name", type: "text" }] },
    {
      name: "Project",
      created_at: true,
      updated_at: true,
      scopeBy: "organizationId",
      fields: [
        { name: "title", type: "text" },
        { name: "status", type: "enum", values: ["active", "archived"], default: "active" },
        { name: "meta", type: "json", nullable: true },
      ],
    },
    { name: "Note", created_at: true, updated_at: true, scopeBy: "orgId", fields: [{ name: "body", type: "text" }, { name: "orgId", type: "integer", nullable: true }] },
    { name: "Task", created_at: true, updated_at: true, scopeBy: "project.organizationId", fields: [{ name: "title", type: "text" }] },
    {
      name: "Invoice",
      created_at: true,
      updated_at: true,
      permissions: { create: ["owner", "admin"], read: ["owner", "admin"], update: ["owner", "admin"], delete: ["owner", "admin"] },
      fields: [{ name: "number", type: "text" }],
    },
    {
      name: "RolePermission",
      created_at: true,
      updated_at: true,
      scopeBy: "organizationId",
      permissions: { create: ["owner"], update: ["owner"], delete: ["owner"] },
      fields: [{ name: "role", type: "text" }, { name: "permission", type: "text" }],
    },
  ],
  relationships: [
    { from: "Organization", to: "Project", type: "OneToMany" },
    { from: "Project", to: "Task", type: "OneToMany" },
    { from: "Organization", to: "RolePermission", type: "OneToMany" },
  ],
};

const gqlCode = (r) => r.json?.errors?.[0]?.extensions?.code;
const gqlClean = (r) => r.status === 200 && r.json?.data && !r.json.errors;
const gqlShow = (r) => `${r.status} ${r.text.slice(0, 300)}`;

async function graphqlCase(name, p, boot) {
  const t = checker(name);
  const { base } = await boot({ APSO_API_KEY: KEY });
  const as = (org, roles = ["member"]) => ({ authorization: `Bearer ${mint({ ...p.claims(org), app_metadata: { org_id: org, roles } })}` });
  const service = key(KEY);
  const gql = (headers, query) => call("POST", `${base}/api/graphql`, { headers, body: { query } });
  const [code, clean, show] = [gqlCode, gqlClean, gqlShow];

  const o1 = await gql(service, 'mutation { createOrganization(input: { name: "Acme" }) { id } }');
  const o2 = await gql(service, 'mutation { createOrganization(input: { name: "Beta" }) { id } }');
  if (!t.assert("[R13] graphql: a service caller creates organizations", clean(o1) && clean(o2), show(o1))) return t.failures;
  const [id1, id2] = [o1.json.data.createOrganization.id, o2.json.data.createOrganization.id];
  const ana = as(String(id1));
  const ben = as(String(id2));

  // [317.3] A signed-in caller reads an entity through a GraphQL query.
  const made = await gql(ana, 'mutation { createProject(input: { title: "Roadmap" }) { id organizationId } }');
  if (!t.assert("[R8] graphql [317.3]: a user creates a project with no tenant in the input, and it gets the caller's tenant", clean(made) && made.json.data.createProject.organizationId === id1, show(made)))
    return t.failures;
  const roadmap = made.json.data.createProject.id;
  const read = await gql(ana, "{ projects { id title organizationId createdAt } }");
  t.assert(
    "[R6] graphql [317.3]: a signed-in user reads its project through a query",
    clean(read) && read.json.data.projects.some((x) => x.id === roadmap && x.title === "Roadmap" && x.organizationId === id1 && x.createdAt),
    show(read)
  );

  // [317.4] A GraphQL query with no credentials is refused.
  const anonymous = await gql({}, "{ projects { id } }");
  t.assert("[R1] graphql [317.4]: a query with no credentials is refused with 401 and no data", anonymous.status === 401 && !("data" in (anonymous.json ?? {})), show(anonymous));

  // [317.5] A caller cannot read or change another tenant's rows.
  const one = await gql(ben, `{ project(id: ${roadmap}) { id } }`);
  t.assert("[R6] graphql [317.5]: another tenant reads null for the project", one.status === 200 && one.json?.data?.project === null, show(one));
  const theirs = await gql(ben, "{ projects { id } }");
  t.assert("[R6] graphql [317.5]: another tenant's list excludes the project", clean(theirs) && !theirs.json.data.projects.some((x) => x.id === roadmap), show(theirs));
  const taken = await gql(ben, `mutation { updateProject(id: ${roadmap}, input: { title: "Taken" }) { id } }`);
  t.assert("[R6] graphql [317.5]: another tenant cannot update the project", code(taken) === "NOT_FOUND", show(taken));
  const gone = await gql(ben, `mutation { deleteProject(id: ${roadmap}) }`);
  t.assert("[R6] graphql [317.5]: another tenant cannot delete the project", code(gone) === "NOT_FOUND", show(gone));
  const still = await gql(ana, `{ project(id: ${roadmap}) { title } }`);
  t.assert("[R6] graphql [317.5]: the project keeps its title for its own tenant", clean(still) && still.json.data.project?.title === "Roadmap", show(still));

  // [317.6] A mutation keeps the caller's tenant whatever the input says.
  const spoof = await gql(ana, `mutation { createProject(input: { title: "Spoof", organizationId: ${id2} }) { id organizationId } }`);
  t.assert("[R8] graphql [317.6]: a create input cannot pick another tenant", clean(spoof) && spoof.json.data.createProject.organizationId === id1, show(spoof));
  if (clean(spoof)) {
    const moved = await gql(ana, `mutation { updateProject(id: ${spoof.json.data.createProject.id}, input: { organizationId: ${id2} }) { organizationId } }`);
    t.assert("[R8] graphql [317.6]: an update input cannot move the project to another tenant", clean(moved) && moved.json.data.updateProject.organizationId === id1, show(moved));
  }

  // [317.7] A caller without the required role cannot run a GraphQL mutation.
  const invoices = async () => (await gql(service, "{ invoices(limit: 200) { id number } }")).json?.data?.invoices ?? [];
  const member = as(String(id1), ["member"]);
  const refused = await gql(member, 'mutation { createInvoice(input: { number: "INV-1" }) { id } }');
  t.assert(
    "[R11] graphql [317.7]: a member cannot create an invoice",
    refused.status === 200 && refused.json?.data?.createInvoice === null && code(refused) === "FORBIDDEN" && refused.json.errors[0].message.startsWith("Missing permission"),
    show(refused)
  );
  t.assert("[R11] graphql [317.7]: the refused create stores no invoice", !(await invoices()).some((x) => x.number === "INV-1"));
  const admitted = await gql(as(String(id1), ["admin"]), 'mutation { createInvoice(input: { number: "INV-1" }) { id } }');
  t.assert("[R11] graphql [317.7]: an admin creates the invoice", clean(admitted) && admitted.json.data.createInvoice.id !== undefined && admitted.json.data.createInvoice.id !== null, show(admitted));

  // [317.13] Each GraphQL operation is held to its entity's permission rule.
  const invoice = admitted.json?.data?.createInvoice?.id;
  if (invoice !== undefined && invoice !== null) {
    for (const [op, operation] of [
      ["read", "{ invoices { id } }"],
      ["update", `mutation { updateInvoice(id: ${invoice}, input: { number: "X" }) { id } }`],
      ["delete", `mutation { deleteInvoice(id: ${invoice}) }`],
    ]) {
      const denied = await gql(member, operation);
      t.assert(`[R11] graphql [317.13]: a member cannot ${op} an invoice`, code(denied) === "FORBIDDEN", show(denied));
      const allowed = await gql(service, operation);
      t.assert(`[R13] graphql [317.13]: a service caller can ${op} an invoice`, clean(allowed), show(allowed));
    }
  }

  // [317.14] A write cannot name a parent row in another tenant through a nested scopeBy.
  const other = await gql(ben, 'mutation { createProject(input: { title: "Theirs" }) { id } }');
  if (t.assert("[R6] graphql [317.14]: another tenant creates a project", clean(other), show(other))) {
    const sneak = await gql(ana, `mutation { createTask(input: { title: "T", projectId: ${other.json.data.createProject.id} }) { id } }`);
    t.assert("[R8] graphql [317.14]: a task cannot be created under another tenant's project", code(sneak) === "FORBIDDEN", show(sneak));
    const tasks = await gql(service, "{ tasks { title } }");
    t.assert("[R8] graphql [317.14]: the refused create stores no task", clean(tasks) && !tasks.json.data.tasks.some((x) => x.title === "T"), show(tasks));
  }

  // [317.15] Two root fields in one query read through one request without a session error.
  const many = await gql(ana, "{ a: projects { id } b: projects(limit: 1, offset: 1) { id } notes { id } }");
  t.assert("[R6] graphql [317.15]: three root fields read in one request", clean(many) && many.json.data.b.length <= 1 && many.json.data.a.length >= 2, show(many));

  // [317.17] An invalid input or list argument is refused as BAD_REQUEST.
  const negative = await gql(ana, "{ projects(limit: -1) { id } }");
  t.assert("[R0] graphql [317.17]: a negative limit is refused", code(negative) === "BAD_REQUEST", show(negative));
  const invalid = await gql(ana, 'mutation { createProject(input: { title: "Bad", meta: "not an object" }) { id } }');
  t.assert("[R0] graphql [317.17]: an input that fails ProjectCreate is refused", code(invalid) === "BAD_REQUEST", show(invalid));
  const all = await gql(service, "{ projects(limit: 200) { title } }");
  t.assert("[R0] graphql [317.17]: the refused create stores no project", clean(all) && !all.json.data.projects.some((x) => x.title === "Bad"), show(all));
  return t.failures;
}

// ---------- TypeScript GraphQL (apsoai/cli#316) ----------
// A TypeScript service generated with "apiType": "graphql" serves POST /graphql
// (no /api prefix) with the nestjs-query operations: project, projects,
// createOneProject, updateOneProject and deleteOneProject. Each one meets the
// same API key, sign-in, permission and tenant rules as the REST route for it.
// A refused operation is an error with extensions.code UNAUTHENTICATED or
// FORBIDDEN, and the HTTP status stays 200. The cases name the scenarios of
// features/316.feature.
//
// Use the pinned TypeScript template for this case.
/** The nodes of a nestjs-query connection field in a GraphQL answer. */
const nodes = (r, field) => (r.json?.data?.[field]?.edges ?? []).map((e) => e.node);

async function graphqlTsCase(name, p, boot, project) {
  const t = checker(name);
  if (!fs.existsSync(path.join(project, "src", "app-module.loader.ts"))) {
    t.assert("[R0] graphql [316.1]: the project's template boots the GraphQL app module (apsoai/service-template-ts#63)", false, "src/app-module.loader.ts is missing from the pinned template");
    return t.failures;
  }
  const { base } = await boot({ APSO_API_KEY: KEY });
  const as = (org, roles = ["member"], extra = {}) => ({ authorization: `Bearer ${mint({ ...p.claims(org), "app_metadata": { "org_id": org, roles }, ...extra })}` });
  const service = key(KEY);
  const gql = (headers, query) => call("POST", `${base}/graphql`, { headers, body: { query } });
  const [code, clean, show] = [gqlCode, gqlClean, gqlShow];
  const refused = (r, expected) => r.status === 200 && code(r) === expected;

  // [316.1] The started service's schema: a query and three mutations per entity, no many-row mutation.
  const schema = await gql(service, "{ __schema { queryType { fields { name } } mutationType { fields { name } } } }");
  const queries = new Set((schema.json?.data?.__schema?.queryType?.fields ?? []).map((f) => f.name));
  const mutations = (schema.json?.data?.__schema?.mutationType?.fields ?? []).map((f) => f.name);
  t.assert(
    "[R0] graphql [316.1]: the schema has the one-row and list queries for each entity",
    ["organization", "organizations", "project", "projects", "task", "tasks", "invoice", "invoices"].every((f) => queries.has(f)),
    show(schema)
  );
  t.assert(
    "[R0] graphql [316.1]: the schema has the create, update and delete mutations for each entity",
    ["Organization", "Project", "Task", "Invoice"].every((e) => ["createOne", "updateOne", "deleteOne"].every((op) => mutations.includes(op + e))),
    show(schema)
  );
  t.assert("[R0] graphql [316.1]: the schema has no many-row mutation", !mutations.some((m) => /^(createMany|updateMany|deleteMany)/.test(m)), mutations.join(", "));

  const o1 = await gql(service, 'mutation { createOneOrganization(input: { organization: { name: "Acme" } }) { id } }');
  const o2 = await gql(service, 'mutation { createOneOrganization(input: { organization: { name: "Beta" } }) { id } }');
  if (!t.assert("[R13] graphql [316.3]: a service caller creates organizations", clean(o1) && clean(o2), show(o1))) return t.failures;
  const [id1, id2] = [o1.json.data.createOneOrganization.id, o2.json.data.createOneOrganization.id];
  const ana = as(String(id1));
  const ben = as(String(id2));

  // [316.3] A signed-in caller reads an entity through a GraphQL query.
  const made = await gql(ana, 'mutation { createOneProject(input: { project: { title: "Roadmap" } }) { id organizationId } }');
  if (!t.assert("[R8] graphql [316.3]: a user creates a project with no tenant in the input, and it gets the caller's tenant", clean(made) && made.json.data.createOneProject.organizationId === id1, show(made)))
    return t.failures;
  const roadmap = made.json.data.createOneProject.id;
  const read = await gql(ana, "{ projects { edges { node { id title organizationId } } } }");
  t.assert(
    "[R6] graphql [316.3]: a signed-in user reads its project through a query",
    clean(read) && nodes(read, "projects").some((x) => x.id === roadmap && x.title === "Roadmap" && x.organizationId === id1),
    show(read)
  );

  // [316.4] A GraphQL query with no credentials is refused.
  const unauthenticated = (r) => refused(r, "UNAUTHENTICATED") && r.json.data === null;
  const anonymous = await gql({}, "{ projects { edges { node { id } } } }");
  t.assert("[R1] graphql [316.4]: a query with no credentials is UNAUTHENTICATED with no data", unauthenticated(anonymous), show(anonymous));
  const wrongKey = await gql(key("wrong-key"), "{ projects { edges { node { id } } } }");
  t.assert("[R5] graphql [316.4]: a query with a wrong x-api-key is UNAUTHENTICATED with no data", unauthenticated(wrongKey), show(wrongKey));
  const now = Math.floor(Date.now() / 1000);
  const expired = await gql(as(String(id1), ["member"], { iat: now - 1000, exp: now - 60 }), "{ projects { edges { node { id } } } }");
  t.assert("[R2] graphql [316.4]: a query with an expired token is UNAUTHENTICATED with no data", unauthenticated(expired), show(expired));

  // [316.5] A caller cannot read or change another tenant's rows.
  const one = await gql(ben, `{ project(id: ${roadmap}) { id } }`);
  t.assert("[R6] graphql [316.5]: another tenant cannot read the project", refused(one, "FORBIDDEN") && (one.json.data?.project ?? null) === null, show(one));
  const theirs = await gql(ben, "{ projects { edges { node { id } } } }");
  t.assert("[R6] graphql [316.5]: another tenant's list excludes the project", clean(theirs) && !nodes(theirs, "projects").some((x) => x.id === roadmap), show(theirs));
  const filtered = await gql(ben, `{ projects(filter: { organizationId: { eq: ${id1} } }) { edges { node { id } } } }`);
  t.assert("[R7] graphql [316.5]: a filter on another tenant's id returns no rows", clean(filtered) && nodes(filtered, "projects").length === 0, show(filtered));
  const widened = await gql(ben, `{ projects(filter: { or: [{ organizationId: { eq: ${id1} } }, { id: { gt: 0 } }] }) { edges { node { id } } } }`);
  t.assert("[R7] graphql: an or group in the filter does not widen the list past the tenant", clean(widened) && !nodes(widened, "projects").some((x) => x.id === roadmap), show(widened));
  const noTenant = await gql(as(), "{ projects { edges { node { id } } } }");
  t.assert("[R9] graphql: a user with no tenant is refused a tenant-scoped list", refused(noTenant, "FORBIDDEN"), show(noTenant));
  const taken = await gql(ben, `mutation { updateOneProject(input: { id: ${roadmap}, update: { title: "Taken" } }) { id } }`);
  t.assert("[R6] graphql [316.5]: another tenant cannot update the project", refused(taken, "FORBIDDEN"), show(taken));
  const gone = await gql(ben, `mutation { deleteOneProject(input: { id: ${roadmap} }) { id } }`);
  t.assert("[R6] graphql [316.5]: another tenant cannot delete the project", refused(gone, "FORBIDDEN"), show(gone));
  const still = await gql(ana, `{ project(id: ${roadmap}) { title } }`);
  t.assert("[R6] graphql [316.5]: the project keeps its title for its own tenant", clean(still) && still.json.data.project?.title === "Roadmap", show(still));

  // [316.6] A mutation keeps the caller's tenant whatever the input says.
  const spoof = await gql(ana, `mutation { createOneProject(input: { project: { title: "Spoof", organizationId: ${id2} } }) { id organizationId } }`);
  t.assert("[R8] graphql [316.6]: a create input cannot pick another tenant", clean(spoof) && spoof.json.data.createOneProject.organizationId === id1, show(spoof));
  if (clean(spoof)) {
    const moved = await gql(ana, `mutation { updateOneProject(input: { id: ${spoof.json.data.createOneProject.id}, update: { organizationId: ${id2} } }) { organizationId } }`);
    t.assert("[R8] graphql [316.6]: an update input cannot move the project to another tenant", clean(moved) && moved.json.data.updateOneProject.organizationId === id1, show(moved));
    // [316.14] counts this tenant's projects, so the spoof goes.
    const removed = await gql(ana, `mutation { deleteOneProject(input: { id: ${spoof.json.data.createOneProject.id} }) { id } }`);
    t.assert("[R6] graphql [316.6]: a user deletes its own project", clean(removed), show(removed));
  }

  // [316.7] A caller without the required role cannot run a GraphQL mutation.
  const invoices = async () => nodes(await gql(service, "{ invoices(paging: { first: 100 }) { edges { node { id number } } } }"), "invoices");
  const member = as(String(id1), ["member"]);
  const denied = await gql(member, 'mutation { createOneInvoice(input: { invoice: { number: "INV-1" } }) { id } }');
  t.assert(
    "[R11] graphql [316.7]: a member cannot create an invoice",
    refused(denied, "FORBIDDEN") && denied.json.errors[0].message.startsWith("Missing permission"),
    show(denied)
  );
  const stored = await invoices();
  t.assert("[R11] graphql [316.7]: the refused create stores no invoice", !stored.some((x) => x.number === "INV-1"));
  const admitted = await gql(as(String(id1), ["admin"]), 'mutation { createOneInvoice(input: { invoice: { number: "INV-1" } }) { id } }');
  t.assert("[R11] graphql [316.7]: an admin creates the invoice", clean(admitted) && admitted.json.data.createOneInvoice.id !== undefined && admitted.json.data.createOneInvoice.id !== null, show(admitted));
  const byKey = await gql(service, 'mutation { createOneInvoice(input: { invoice: { number: "INV-2" } }) { id } }');
  t.assert("[R13] graphql [316.7]: a service caller creates an invoice", clean(byKey), show(byKey));

  // [316.13] Each GraphQL operation is held to its entity's permission rule.
  const invoice = admitted.json?.data?.createOneInvoice?.id;
  if (invoice !== undefined && invoice !== null) {
    for (const [op, operation] of [
      ["read", "{ invoices { edges { node { id } } } }"],
      ["update", `mutation { updateOneInvoice(input: { id: ${invoice}, update: { number: "X" } }) { id } }`],
      ["delete", `mutation { deleteOneInvoice(input: { id: ${invoice} }) { id } }`],
    ]) {
      // eslint-disable-next-line no-await-in-loop -- read, update and delete run in order on one row
      const no = await gql(member, operation);
      t.assert(`[R11] graphql [316.13]: a member cannot ${op} an invoice`, refused(no, "FORBIDDEN"), show(no));
      // eslint-disable-next-line no-await-in-loop -- the delete must run last
      const yes = await gql(service, operation);
      t.assert(`[R13] graphql [316.13]: a service caller can ${op} an invoice`, clean(yes), show(yes));
    }
  }

  const backlog = await gql(ana, 'mutation { createOneProject(input: { project: { title: "Backlog" } }) { id } }');
  t.assert("[R6] graphql [316.14]: a user creates a second project", clean(backlog), show(backlog));

  // [316.8] A write cannot name a parent row in another tenant through a nested scopeBy.
  const other = await gql(ben, 'mutation { createOneProject(input: { project: { title: "Theirs" } }) { id } }');
  if (t.assert("[R6] graphql [316.8]: another tenant creates a project", clean(other), show(other))) {
    const theirProject = other.json.data.createOneProject.id;
    const sneak = await gql(ana, `mutation { createOneTask(input: { task: { title: "T", projectId: ${theirProject} } }) { id } }`);
    t.assert("[R8] graphql [316.8]: a task cannot be created under another tenant's project", refused(sneak, "FORBIDDEN"), show(sneak));
    const tasks = await gql(service, "{ tasks(paging: { first: 100 }) { edges { node { id title projectId } } } }");
    t.assert("[R8] graphql [316.8]: the refused create stores no task", clean(tasks) && !nodes(tasks, "tasks").some((x) => x.title === "T"), show(tasks));
    const mine = await gql(ana, `mutation { createOneTask(input: { task: { title: "Mine", projectId: ${roadmap} } }) { id projectId } }`);
    if (t.assert("[R6] graphql [316.8]: a user creates a task under its own project", clean(mine), show(mine))) {
      const mineId = mine.json.data.createOneTask.id;
      const move = await gql(ana, `mutation { updateOneTask(input: { id: ${mineId}, update: { projectId: ${theirProject} } }) { id } }`);
      t.assert("[R8] graphql [316.8]: a task cannot be moved under another tenant's project", refused(move, "FORBIDDEN"), show(move));
      const kept = await gql(ana, `{ task(id: ${mineId}) { projectId } }`);
      t.assert("[R8] graphql [316.8]: the task keeps its project", clean(kept) && kept.json.data.task.projectId === roadmap, show(kept));
      const benTasks = await gql(ben, "{ tasks { edges { node { id } } } }");
      t.assert("[R6] graphql [316.8]: another tenant's task list excludes the task", clean(benTasks) && !nodes(benTasks, "tasks").some((x) => x.id === mineId), show(benTasks));
      if (clean(backlog)) {
        const backlogId = backlog.json.data.createOneProject.id;
        const moved = await gql(ana, `mutation { updateOneTask(input: { id: ${mineId}, update: { projectId: ${backlogId} } }) { projectId } }`);
        t.assert("[R6] graphql: a user moves a task between its own projects", clean(moved) && moved.json.data.updateOneTask.projectId === backlogId, show(moved));
      }
      const step = await gql(ana, `mutation { createOneTaskStep(input: { taskStep: { title: "Write", taskId: ${mineId} } }) { id } }`);
      if (t.assert("[R6] graphql: a user creates a row with a two-hop scope", clean(step), show(step))) {
        const stepId = step.json.data.createOneTaskStep.id;
        const updated = await gql(ana, `mutation { updateOneTaskStep(input: { id: ${stepId}, update: { title: "Review" } }) { title } }`);
        t.assert("[R6] graphql: a user updates a row with a two-hop scope", clean(updated) && updated.json.data.updateOneTaskStep.title === "Review", show(updated));
        const read = await gql(ana, `{ taskStep(id: ${stepId}) { title } }`);
        t.assert("[R6] graphql: a user reads a row with a two-hop scope", clean(read) && read.json.data.taskStep.title === "Review", show(read));
        const removed = await gql(ana, `mutation { deleteOneTaskStep(input: { id: ${stepId} }) { id title } }`);
        t.assert("[R6] graphql: a delete returns the original ID and fields", clean(removed) && removed.json.data.deleteOneTaskStep.id === stepId && removed.json.data.deleteOneTaskStep.title === "Review", show(removed));
      }
    }
  }

  // [316.14] Root fields in one request keep their own scope and filter.
  const many = await gql(
    as(String(id1), ["admin"]),
    '{ a: projects { edges { node { id } } } b: projects(filter: { title: { eq: "Backlog" } }) { edges { node { id } } } c: invoices { edges { node { id } } } }'
  );
  t.assert(
    "[R6] graphql [316.14]: three root fields in one request each keep their own filter and the tenant's",
    clean(many) && many.json.data.a.edges.length === 2 && many.json.data.b.edges.length === 1,
    show(many)
  );
  return t.failures;
}

if (language === "python") {
  const jwtProvider = cases.jwt;
  cases.graphql = { auth: jwtProvider.auth, schema: GRAPHQL_SCHEMA, claims: jwtProvider.claims, run: (name, p, boot) => graphqlCase(name, p, boot) };
}
if (language === "typescript") {
  const jwtProvider = cases.jwt;
  cases.graphql = {
    auth: jwtProvider.auth,
    schema: {
      ...GRAPHQL_SCHEMA,
      entities: [...GRAPHQL_SCHEMA.entities, { name: "TaskStep", scopeBy: "task.project.organizationId", fields: [{ name: "title", type: "text" }] }],
      relationships: [...GRAPHQL_SCHEMA.relationships, { from: "TaskStep", to: "Task", type: "ManyToOne" }],
    },
    claims: jwtProvider.claims,
    run: (name, p, boot, project) => graphqlTsCase(name, p, boot, project),
  };
  cases["graphql-unscoped"] = {
    schema: { apiType: "graphql", entities: [GRAPHQL_SCHEMA.entities[0]], relationships: [] },
    async run(name, _p, boot, project) {
      const t = checker(name);
      const guards = fs.readFileSync(path.join(project, "src", "autogen", "guards", "guards.module.ts"), "utf8");
      t.assert("[R0] graphql: a schema with no scope rules has request middleware", guards.includes("consumer.apply(RequestContextMiddleware)"));
      const { base } = await boot({ APSO_API_KEY: KEY });
      const gql = (query) => call("POST", `${base}/graphql`, { headers: key(KEY), body: { query } });
      const made = await gql('mutation { createOneOrganization(input: { organization: { name: "Acme" } }) { id } }');
      if (!t.assert("[R13] graphql: a service caller creates an unscoped row", gqlClean(made), gqlShow(made))) return t.failures;
      const id = made.json.data.createOneOrganization.id;
      const changed = await gql(`mutation { updateOneOrganization(input: { id: ${id}, update: { name: "Beta" } }) { id name } }`);
      t.assert("[R13] graphql: a service caller updates an unscoped row", gqlClean(changed) && changed.json.data.updateOneOrganization.name === "Beta", gqlShow(changed));
      const read = await gql(`{ organization(id: ${id}) { id name } }`);
      t.assert("[R13] graphql: a service caller reads an unscoped row", gqlClean(read) && read.json.data.organization.name === "Beta", gqlShow(read));
      const deleted = await gql(`mutation { deleteOneOrganization(input: { id: ${id} }) { id name } }`);
      t.assert("[R13] graphql: an unscoped delete returns the original ID and fields", gqlClean(deleted) && deleted.json.data.deleteOneOrganization.id === id && deleted.json.data.deleteOneOrganization.name === "Beta", gqlShow(deleted));
      return t.failures;
    },
  };
  cases["graphql-scoped-key"] = {
    auth: jwtProvider.auth,
    claims: jwtProvider.claims,
    schema: {
      apiType: "graphql",
      entities: [{
        name: "Profile",
        scopeBy: "userId",
        fields: [{ name: "userId", type: "text", primary: true }, { name: "displayName", type: "text" }],
      }],
      relationships: [],
    },
    async run(name, p, boot) {
      const t = checker(name);
      const { base } = await boot({ APSO_API_KEY: KEY });
      const headers = { authorization: `Bearer ${mint({ ...p.claims("1"), sub: "profile-owner" })}` };
      const gql = (query) => call("POST", `${base}/graphql`, { headers, body: { query } });
      const made = await gql('mutation { createOneProfile(input: { profile: { displayName: "Original" } }) { userId } }');
      if (!t.assert("[R8] the signed-in user creates a profile under its own primary key", gqlClean(made) && made.json.data.createOneProfile.userId === "profile-owner", gqlShow(made))) return t.failures;
      const updated = await gql('mutation { updateOneProfile(input: { id: "profile-owner", update: { displayName: "Updated" } }) { userId displayName } }');
      const row = updated.json?.data?.updateOneProfile;
      t.assert("[R8] the user updates its own profile and keeps its primary key", gqlClean(updated) && row?.userId === "profile-owner" && row.displayName === "Updated", gqlShow(updated));
      return t.failures;
    },
  };
}

// ---------- GraphQL (apsoai/cli#318, Go) ----------
// The same schema with apiType "Graphql": every check goes through POST
// /api/graphql. Each case names its rule and the scenario in
// features/318.feature it proves.

/** POST a GraphQL request; a string body is sent as it is. */
async function graphqlCall(base, headers, body) {
  try {
    const res = await fetch(`${base}/api/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, text, json };
  } catch (e) {
    return { status: 0, text: String(e), json: undefined };
  }
}
const gqlError = (res) => res.json?.errors?.[0]?.message ?? "";
const gqlData = (res) => res.json?.data ?? {};

/** [318.6] to [318.11], [318.16] to [318.21] on the generic jwt provider. */
async function goGraphqlCase(name, p, boot, project) {
  const t = checker(name);
  const { base } = await boot({ APSO_API_KEY: KEY });
  const bearer = (token) => ({ authorization: `Bearer ${token}` });
  // A user of organization org with these roles; org undefined is a token with no tenant.
  const as = (roles, org) => bearer(mint({ ...p.claims(org), app_metadata: org === undefined ? {} : { org_id: org, roles } }));
  const q = (headers, query, variables) => graphqlCall(base, headers, { query, variables });

  t.assert(
    "[R1] [318.6] the GraphQL service builds with go build, and go.mod requires github.com/graphql-go/graphql",
    /github\.com\/graphql-go\/graphql v/.test(fs.readFileSync(path.join(project, "go.mod"), "utf8"))
  );
  const noCredential = await q({}, "{ projects { id } }");
  t.assert("[R1] [318.8] a GraphQL query with no credentials gets 401 and no data", noCredential.status === 401 && noCredential.json?.data === undefined, `${noCredential.status} ${noCredential.text.slice(0, 200)}`);
  t.expect("[R5] [318.8] a GraphQL query with a wrong API key gets 401", await q(key("sk_wrong"), "{ projects { id } }"), 401);

  const org1 = await call("POST", base + ORGS, { headers: key(KEY), body: { name: "Acme" } });
  const org2 = await call("POST", base + ORGS, { headers: key(KEY), body: { name: "Beta" } });
  if (!t.expect("[R13] key caller creates organization 1", org1, 200, 201) || !t.expect("[R13] key caller creates organization 2", org2, 200, 201)) return t.failures;
  const [id1, id2] = [String(org1.json.id), String(org2.json.id)];
  const owner1 = as(["owner"], id1);
  const owner2 = as(["owner"], id2);
  const member1 = as(["member"], id1);
  const projectCount = async () => rows((await call("GET", `${base}${PROJECTS}?limit=200`, { headers: key(KEY) })).json).length;
  const projectById = async (id) => call("GET", `${base}${PROJECTS}/${id}`, { headers: key(KEY) });

  // [318.7] A signed-in caller reads its tenant's rows.
  const alpha = await q(owner1, `mutation { createProject(input: {title: "Alpha"}) { id title organizationId } }`);
  const aid = gqlData(alpha).createProject?.id;
  if (!t.assert("[R6,R8] [318.7] an owner of organization 1 creates Project Alpha through GraphQL, in organization 1", aid && String(gqlData(alpha).createProject.organizationId) === id1, alpha.text.slice(0, 300))) return t.failures;
  const mine = await q(owner1, "{ projects { id title } }");
  t.assert("[R2,R6] [318.7] an owner of organization 1 lists projects: 200, Alpha is there, no errors", mine.status === 200 && !mine.json?.errors && (gqlData(mine).projects ?? []).some((r) => r.title === "Alpha"), mine.text.slice(0, 300));

  // [318.10] Another tenant's rows.
  const theirs = await q(owner2, "{ projects { id title } }");
  t.assert("[R6] [318.10] an owner of organization 2 lists projects without Alpha", theirs.status === 200 && Array.isArray(gqlData(theirs).projects) && !gqlData(theirs).projects.some((r) => r.title === "Alpha"), theirs.text.slice(0, 300));
  const theirOne = await q(owner2, `{ project(id: "${aid}") { id title } }`);
  t.assert("[R6] [318.10] an owner of organization 2 reading Alpha by id gets an error ending in not found", gqlError(theirOne).endsWith("not found") && gqlData(theirOne).project == null, theirOne.text.slice(0, 300));

  // [318.16] Another tenant's row cannot be changed or deleted.
  const update = await q(owner2, `mutation { updateProject(id: "${aid}", input: {title: "Beta"}) { id title } }`);
  t.assert("[R6] [318.16] an owner of organization 2 cannot update Alpha: not found", gqlError(update).endsWith("not found"), update.text.slice(0, 300));
  const remove = await q(owner2, `mutation { deleteProject(id: "${aid}") }`);
  t.assert("[R6] [318.16] an owner of organization 2 cannot delete Alpha: not found", gqlError(remove).endsWith("not found"), remove.text.slice(0, 300));
  const still = await projectById(aid);
  t.assert("[R6] [318.16] Alpha still exists with title Alpha", still.status === 200 && still.json?.title === "Alpha", `${still.status} ${still.text.slice(0, 200)}`);

  // [318.11] A create takes the caller's tenant, whatever the input says.
  const note = await q(owner2, `mutation { createNote(input: {body: "x", orgId: ${id1}}) { id orgId } }`);
  t.assert("[R8] [318.11] createNote with orgId 1 as an owner of organization 2 stores organization 2", String(gqlData(note).createNote?.orgId) === id2, note.text.slice(0, 300));

  // [318.17] No tenant claim on a scopeBy entity.
  const noTenant = await q(as(["owner"], undefined), "{ projects { id } }");
  t.assert('[R9] [318.17] a user token with no tenant gets "no tenant in the auth context" and no projects', gqlError(noTenant) === "no tenant in the auth context" && gqlData(noTenant).projects == null, noTenant.text.slice(0, 300));

  // [318.9] A role outside the permission list cannot run the mutation.
  const invoice = await call("POST", `${base}${route("Invoices")}`, { headers: key(KEY), body: { total: 100, organizationId: Number(id1) } });
  if (t.expect("[R13] key caller creates an invoice in organization 1", invoice, 200, 201)) {
    const iid = invoice.json.id;
    const denied = await q(member1, `mutation { deleteInvoice(id: "${iid}") }`);
    t.assert('[R11] [318.9] a member of organization 1 running deleteInvoice gets "Missing permission ..." and no result', gqlError(denied).startsWith("Missing permission") && gqlData(denied).deleteInvoice == null, denied.text.slice(0, 300));
    t.expect("[R11] [318.9] the invoice still exists", await call("GET", `${base}${route("Invoices")}/${iid}`, { headers: key(KEY) }), 200);
    const read = await q(member1, "{ invoices { id } }");
    t.assert('[R11] a member cannot list invoices through GraphQL: "Missing permission invoice:read"', gqlError(read) === "Missing permission invoice:read", read.text.slice(0, 300));
    t.assert("[R11] [318.9] the refused delete leaves data", denied.json?.data != null && "deleteInvoice" in denied.json.data, denied.text.slice(0, 300));
    const allowed = await q(owner1, `mutation { deleteInvoice(id: "${iid}") }`);
    t.assert("[R11] an owner deletes the invoice through GraphQL", gqlData(allowed).deleteInvoice === true && !allowed.json?.errors, allowed.text.slice(0, 300));
  }

  // [318.28] A database grant opens a mutation in its own tenant only.
  const grant = await call("POST", `${base}${route("RolePermissions")}`, { headers: owner1, body: { role: "member", permission: "invoice:delete" } });
  const granted = await call("POST", `${base}${route("Invoices")}`, { headers: key(KEY), body: { total: 200, organizationId: Number(id1) } });
  if (t.expect("[R12] [318.28] an owner of organization 1 grants members invoice:delete", grant, 200, 201) && t.expect("[R13] key caller creates a second invoice in organization 1", granted, 200, 201)) {
    const gid = granted.json.id;
    const other = await q(as(["member"], id2), `mutation { deleteInvoice(id: "${gid}") }`);
    t.assert('[R12] [318.28] a member of organization 2 running deleteInvoice gets "Missing permission ..."', gqlError(other).startsWith("Missing permission") && gqlData(other).deleteInvoice == null, other.text.slice(0, 300));
    const own = await q(member1, `mutation { deleteInvoice(id: "${gid}") }`);
    t.assert("[R12] [318.28] a member of organization 1 deletes the invoice through GraphQL after the grant", gqlData(own).deleteInvoice === true && !own.json?.errors, own.text.slice(0, 300));
  }

  // [318.18] A malformed body or key is refused before a service call.
  t.expect("[R0] [318.18] the body \"not json\" gets 400", await graphqlCall(base, owner1, "not json"), 400);
  const injected = await q(owner1, `{ project(id: "1 OR 1=1") { id } }`);
  t.assert("[R7] [318.18] the id \"1 OR 1=1\" is an error that names the id, and no project", gqlError(injected).includes("id") && gqlData(injected).project == null, injected.text.slice(0, 300));

  // [318.19] A create without a required field.
  const before = await projectCount();
  const untitled = await q(owner1, "mutation { createProject(input: {}) { id } }");
  t.assert("[R0] [318.19] createProject with no title has errors", Array.isArray(untitled.json?.errors) && untitled.json.errors.length > 0, untitled.text.slice(0, 300));
  t.assert("[R0] [318.19] and no project row was added", (await projectCount()) === before);

  // [318.22] Data after the JSON object: the whole body is refused, and nothing runs.
  const trailing = await graphqlCall(base, owner1, JSON.stringify({ query: `mutation { deleteProject(id: "${aid}") }` }) + "garbage");
  t.assert("[R0] [318.22] a valid deleteProject body followed by garbage gets 400", trailing.status === 400, `${trailing.status} ${trailing.text.slice(0, 300)}`);
  t.expect("[R0] [318.22] and Alpha still exists", await projectById(aid), 200);

  // [318.20] Variables, and a delete that succeeds.
  const gone = await q(owner1, "mutation ($id: String!) { deleteProject(id: $id) }", { id: String(aid) });
  t.assert("[R6] [318.20] deleteProject with the id in variables answers true", gqlData(gone).deleteProject === true && !gone.json?.errors, gone.text.slice(0, 300));
  t.expect("[R6] [318.20] Alpha no longer exists", await projectById(aid), 404);

  // [318.21] At most 20 root fields.
  const wide = await q(owner1, `{ ${Array.from({ length: 21 }, (_, i) => `p${i}: projects { id }`).join(" ")} }`);
  t.assert('[R0] [318.21] 21 aliased "projects" fields get 400 with "at most 20 root fields"', wide.status === 400 && gqlError(wide).includes("at most 20 root fields"), `${wide.status} ${wide.text.slice(0, 300)}`);
  t.expect("[R0] [318.21] 20 root fields are answered", await q(owner1, `{ ${Array.from({ length: 20 }, (_, i) => `p${i}: projects { id }`).join(" ")} }`), 200);

  // [318.23] The limit counts the operation that runs, with its fragments.
  const fields = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i}: projects { id }`).join(" ");
  const named = await graphqlCall(base, owner1, { query: `query A { ${fields("a", 11)} } query B { ${fields("b", 11)} }`, operationName: "A" });
  t.assert("[R0] [318.23] two operations of 11 root fields each, with operationName A: 200 and no errors", named.status === 200 && !named.json?.errors && Object.keys(gqlData(named)).length === 11, `${named.status} ${named.text.slice(0, 300)}`);
  const fragmented = await q(owner1, `query { ...F ... on Query { ${fields("i", 10)} } } fragment F on Query { ${fields("f", 11)} }`);
  t.assert('[R0] [318.23] 21 root fields in a named fragment and an inline fragment get 400 with "at most 20 root fields"', fragmented.status === 400 && gqlError(fragmented).includes("at most 20 root fields"), `${fragmented.status} ${fragmented.text.slice(0, 300)}`);
  return t.failures;
}

/** [318.12] With better-auth, a signed-in user cannot reach an auth entity through GraphQL. */
async function graphqlAuthEntitiesCase(name, _p, boot) {
  const t = checker(name);
  const { base } = await boot({ APSO_API_KEY: KEY });
  const issuer = await betterAuthIssuer();
  const user = { authorization: `Bearer ${(await issuer.user("gql@apso.test")).token}` };
  const q = (headers, query) => graphqlCall(base, headers, { query });
  const read = await q(user, "{ sessions { id } }");
  t.assert('[R28] [318.12] a signed-in user listing sessions through GraphQL gets "Forbidden" and no sessions', gqlError(read) === "Forbidden" && gqlData(read).sessions == null, read.text.slice(0, 300));
  const write = await q(user, `mutation { createSession(input: {token: "forged", expiresAt: "${new Date(Date.now() + 3600e3).toISOString()}", userId: "${crypto.randomUUID()}"}) { id } }`);
  t.assert('[R28] a signed-in user creating a session through GraphQL gets "Forbidden"', gqlError(write) === "Forbidden", write.text.slice(0, 300));
  const users = await q(user, "{ users { id email } }");
  t.assert('[R28] a signed-in user listing users through GraphQL gets "Forbidden"', gqlError(users) === "Forbidden", users.text.slice(0, 300));
  const asKey = await q(key(KEY), "{ sessions { id } }");
  t.assert("[R13,R28] [318.12] the same query with a valid API key has no errors", asKey.status === 200 && !asKey.json?.errors && Array.isArray(gqlData(asKey).sessions), asKey.text.slice(0, 300));
  return t.failures;
}

/** [318.26] apiType Graphql with top-level http false: no GraphQL code or route, a warning, and the service builds. */
async function graphqlNoEntityCase(name, _p, boot, project) {
  const t = checker(name);
  const rootFolder = JSON.parse(fs.readFileSync(path.join(project, ".apsorc"), "utf8")).rootFolder || ".";
  const autogen = [path.join(project, rootFolder, "autogen"), path.join(project, "autogen")].find((d) => fs.existsSync(d)) ?? path.join(project, "autogen");
  t.assert("[R1] [318.26] apso generate writes no gqlapi/ when no entity is exposed", fs.existsSync(path.join(autogen, "routes")) && !fs.existsSync(path.join(autogen, "gqlapi")), autogen);
  t.assert('[R1] [318.26] apso generate warns "GraphQL has no entity to serve"', lastGenerateOutput.includes("GraphQL has no entity to serve"), lastGenerateOutput.slice(0, 500));
  let built = true;
  try {
    sh("go", ["build", "./..."], { cwd: project });
  } catch (e) {
    built = String(e.message).slice(0, 500);
  }
  t.assert("[R1] [318.26] go build ./... exits with code 0", built === true, String(built));
  const { base } = await boot({ APSO_API_KEY: KEY });
  t.expect("[R1] [318.26] the service has no /api/graphql route", await graphqlCall(base, key(KEY), { query: "{ organizations { id } }" }), 404);
  return t.failures;
}

/** [318.15] No auth block and no permissions: the service builds, and the key guard still holds. */
async function graphqlNoAuthCase(name, _p, boot) {
  const t = checker(name);
  const { base } = await boot({ APSO_API_KEY: KEY });
  t.expect("[R1] [318.15] with no auth block, a GraphQL query with no credentials gets 401", await graphqlCall(base, {}, { query: "{ organizations { id } }" }), 401);
  const made = await graphqlCall(base, key(KEY), { query: 'mutation { createOrganization(input: {name: "Acme"}) { id name } }' });
  t.assert("[R13] [318.15] with no auth block, a key caller creates an organization through GraphQL", gqlData(made).createOrganization?.name === "Acme" && !made.json?.errors, made.text.slice(0, 300));
  const list = await graphqlCall(base, key(KEY), { query: "{ organizations { id name } }" });
  t.assert("[R13] [318.15] with no auth block, a key caller lists it", (gqlData(list).organizations ?? []).some((o) => o.name === "Acme"), list.text.slice(0, 300));
  return t.failures;
}

async function goScopedExtensions(name, p, boot) {
  const t = checker(name);
  const { base } = await boot({ APSO_API_KEY: KEY });
  const user = (tenant, roles = ["member"]) => ({
    authorization: `Bearer ${mint({ ...p.claims(tenant), app_metadata: { org_id: tenant, roles } }, p.signWith)}`,
  });
  const service = key(KEY);
  const send = (method, url, headers, body) => call(method, base + url, { headers, body });
  const seed = async (url, body) => {
    const res = await send("POST", url, service, body);
    if (!t.expect(`[R6] seed ${url}`, res, 201)) throw new Error("Could not prepare the Go reports fixture");
    return res.json;
  };
  const a = await seed(ORGS, { name: "One" });
  const b = await seed(ORGS, { name: "Two" });
  const one = user(String(a.id));
  const two = user(String(b.id));
  const reports = "/api/reports";
  const get = (suffix, headers = one) => send("GET", reports + suffix, headers);
  const p1 = await seed(PROJECTS, { title: "Report", organizationId: a.id });
  const p2 = await seed(PROJECTS, { title: "Report", organizationId: b.id });
  await seed(PROJECTS, { title: "Other title", organizationId: a.id });
  const own = await get(`/project/${p1.id}`);
  t.assert("[R6] [315.1] the Gin route returns its caller's row", own.status === 200 && own.json?.id === p1.id, own.text);
  t.expect("[R6] [315.2] the Gin route refuses another tenant's row", await get(`/project/${p2.id}`), 403);
  t.expect("[R6] [315.2] the Gin route requires a complete key mapping", await get(`/no-key-map/${p1.id}`), 403);

  const queried = await get("/projects?title=Report");
  t.assert("[R6] [315.3] the scoped query and count use both filters", queried.status === 200 && queried.json?.count === 1 && queried.json?.rows?.length === 1 && queried.json.rows[0].id === p1.id, queried.text);
  t.expect("[R9] [315.4] the Gin route refuses a user without a tenant", await get(`/project/${p1.id}`, user(undefined)), 403);
  t.expect("[R9] [315.4] the repository refuses a user without a tenant", await get("/projects?title=Report", user(undefined)), 403);
  const background = await get("/background", service);
  t.assert("[R9] [315.4] a background query returns ErrForbidden", background.status === 200 && background.json?.refused === true, background.text);

  const made = await send("POST", reports + "/projects", one, { title: "New report", organizationId: b.id });
  t.assert("[R8] [315.5] a scoped create sets the caller's tenant", made.status === 201 && made.json?.organizationId === a.id, made.text);
  const updated = await send("PATCH", `${reports}/projects/${made.json?.id}`, one, { title: "Changed report", organizationId: b.id });
  t.assert("[R8] [315.5] a scoped update keeps the caller's tenant", updated.status === 200 && updated.json?.organizationId === a.id && updated.json?.title === "Changed report", updated.text);
  t.expect("[R6] [315.5] a scoped delete refuses a different tenant", await send("DELETE", `${reports}/projects/${made.json?.id}`, two), 403);
  t.expect("[R6] [315.5] a scoped delete removes its own row", await send("DELETE", `${reports}/projects/${made.json?.id}`, one), 204);

  const audit = await get("/audit", service);
  t.assert("[R10] [315.6] the explicit unscoped query returns both tenants' rows", audit.status === 200 && rows(audit.json).some((r) => r.id === p1.id) && rows(audit.json).some((r) => r.id === p2.id), audit.text);
  t.expect("[R10] [315.6] the audit policy refuses a user", await get("/audit", one), 403);
  const task = await seed(route("Tasks"), { title: "Nested", projectId: p1.id });
  const inTask = await get(`/task/${task.id}`);
  t.assert("[R6] [315.7] a nested scope accepts its tenant", inTask.status === 200 && inTask.json?.id === task.id, inTask.text);
  t.expect("[R6] [315.7] a nested scope refuses a different tenant", await get(`/task/${task.id}`, two), 403);

  const ticket = await seed(route("Tickets"), { title: "Support", organizationId: b.id });
  t.expect("[R10] [315.8] the bypass role uses the custom route", await get(`/ticket/${ticket.id}`, user(String(a.id), ["support"])), 200);
  t.expect("[R10] [315.8] the service caller uses the custom route", await get(`/project/${p2.id}`, service), 200);
  t.expect("[R10] [315.8] a member stays limited to its own tickets", await get(`/ticket/${ticket.id}`), 403);
  t.expect("[R11] [315.9] the named route preserves entity permissions", await send("POST", reports + "/permissions", one), 403);
  t.expect("[R11] [315.9] the repository preserves entity permissions", await send("POST", reports + "/permissions/direct", one, { role: "reporter", permission: "invoice:read" }), 403);
  t.expect("[R11] [315.9] a permitted role can write through the repository", await send("POST", reports + "/permissions/direct", user(String(a.id), ["owner"]), { role: "reporter", permission: "invoice:read" }), 201);
  return t.failures;
}

async function goPostgrestOnly(name, p, boot) {
  const t = checker(name);
  const { base } = await boot({ APSO_API_KEY: KEY });
  const service = key(KEY);
  const send = (method, url, headers, body) => call(method, base + url, { headers, body });
  const seed = async (url, body) => {
    const res = await send("POST", url, service, body);
    if (!t.expect(`[R6] seed ${url}`, res, 201)) throw new Error("Could not prepare the Go PostgREST fixture");
    return res.json;
  };
  const a = await seed(ORGS, { name: "One" });
  const b = await seed(ORGS, { name: "Two" });
  const own = await seed(PROJECTS, { title: "Report", organizationId: a.id });
  const second = await seed(PROJECTS, { title: "Memo", organizationId: a.id });
  const other = await seed(PROJECTS, { title: "Report", organizationId: b.id });
  const task = await seed(route("Tasks"), { title: "Matching", projectId: own.id });
  await seed(route("Tasks"), { title: "Matching", projectId: other.id });
  const member = { authorization: `Bearer ${mint(p.claims(String(a.id)), p.signWith)}` };
  const get = (query, headers = member) => send("GET", PROJECTS + query, headers);
  const byTitle = await get("?title=eq.Report");
  t.assert("[R6] [326.1] a filter with no dialect header returns the caller's matching rows", byTitle.status === 200 && JSON.stringify(byTitle.json?.map((r) => r.id)) === JSON.stringify([own.id]), byTitle.text);

  const legacy = [
    ["fields", "id,name", "select, for example select=id,name"],
    ["filter", "id||$eq||1", "a column filter, for example age=gt.30 in place of filter=age||$gt||30"],
    ["or", "id||$eq||1", "or=(...), for example or=(age.lt.18,age.gt.65)"],
    ["join", "organization", "an embed in select, for example select=*,posts(title) in place of join=posts||title"],
    ["sort", "id,DESC", "order, for example order=age.desc in place of sort=age,DESC"],
    ["s", "{}", "column filters with or=(...) and and=(...) groups, for example or=(age.lt.18,and(age.gte.65,active.is.true))"],
    ["per_page", "2", "limit"],
    ["page", "1", "limit and offset, where offset = (page - 1) * limit"],
    ["cache", "0", "nothing. PostgREST has no cache parameter, remove it"],
  ];
  const message = (key, replacement) => `The '${key}' query parameter is nestjsx syntax, and this route accepts the PostgREST query syntax only. Use ${replacement}.`;
  const oldFilter = encodeURIComponent(legacy[1][1]);
  const filterMessage = message("filter", legacy[1][2]);
  for (const [key, value, replacement] of legacy) {
    const res = await get(`?${key}=${encodeURIComponent(value)}`, service);
    t.assert(`[R7] [326.2] ${key} names its PostgREST equivalent`, res.status === 400 && res.json?.error === message(key, replacement), res.text);
  }
  const wrongDialect = await get("", { ...service, "x-crud-dialect": "nestjsx" });
  t.assert("[R7] [326.3] the legacy header is refused", wrongDialect.status === 400 && wrongDialect.json?.error === "X-Crud-Dialect 'nestjsx' is not accepted here. This route accepts the postgrest query syntax only.", wrongDialect.text);
  const byId = await get(`/${own.id}?join=organization`, service);
  t.assert("[R7] [326.4] a keyed read refuses the legacy join", byId.status === 400 && byId.json?.error === message("join", legacy[3][2]), byId.text);
  const keyedHeader = await get(`/${own.id}`, { ...service, "x-crud-dialect": "nestjsx" });
  t.expect("[R7] [326.4] a keyed read refuses the legacy header", keyedHeader, 400);
  for (const key of ["filter[]", "filter[0]", "filter"]) {
    const array = await get(`?${encodeURIComponent(key)}=${oldFilter}&${encodeURIComponent(key)}=${oldFilter}`, service);
    t.assert("[R7] [326.5] a nestjsx filter array is refused", array.status === 400 && array.json?.error === filterMessage, array.text);
  }
  const signedIn = await get(`?filter=${oldFilter}`);
  t.assert("[R6,R7] [326.6] an authenticated tenant caller receives the same refusal", signedIn.status === 400 && signedIn.json?.error === filterMessage, signedIn.text);
  const bare = await get("");
  t.assert("[R6] [326.7] the default response is a bare array of the caller's projects", bare.status === 200 && Array.isArray(bare.json) && JSON.stringify(bare.json.map((r) => r.id).sort()) === JSON.stringify([own.id, second.id].sort()), bare.text);
  const zero = await get("?limit=0", { ...member, prefer: "count=exact" });
  t.assert("[R6] [326.7] a count-only list returns its filtered total and no rows", zero.status === 200 && Array.isArray(zero.json) && zero.json.length === 0 && zero.headers.get("content-range") === "*/2", zero.text);

  const client = await mcpClient(base + "/mcp", member);
  try {
    const { tools } = await client.listTools();
    const tool = tools.find((item) => item.name === "list_projects");
    const props = Object.keys(tool?.inputSchema?.properties ?? {});
    t.assert("[R21] [326.8] the Go MCP list tool declares PostgREST options and column filters", ["select", "order", "limit", "offset", "or", "and", "id", "title", "organizationId"].every((key) => props.includes(key)) && legacy.filter(([key]) => key !== "or").every(([key]) => !props.includes(key)), props.join(","));
    const list = await client.callTool({ name: "list_projects", arguments: { title: "eq.Report", select: "id" } });
    t.assert("[R6,R23] [326.8] MCP sends the filter through the guarded REST route", list.isError !== true && list.content?.[0]?.text === JSON.stringify([{ id: own.id }]), JSON.stringify(list.content));
    const embedded = await client.callTool({ name: "list_projects", arguments: { select: "id,tasks!inner(id)", embedded: { "tasks.title": "eq.Matching" } } });
    t.assert("[R6,R23] [326.8] an embedded MCP filter preserves tenant scope", embedded.isError !== true && embedded.content?.[0]?.text === JSON.stringify([{ id: own.id, tasks: [{ id: task.id }] }]), JSON.stringify(embedded.content));
    const partial = await client.callTool({ name: "list_projects", arguments: { select: "id", order: "id.asc", limit: 1 } });
    t.assert("[R6,R23] [326.8] an MCP partial result counts the caller's rows only", partial.content?.[0]?.text === JSON.stringify([{ id: own.id }]) && partial.content?.[1]?.text === "Partial result: rows 0-0 of 2. Send limit and offset for the rest.", JSON.stringify(partial.content));
  } finally {
    await client.close();
  }
  return t.failures;
}

// ---------- Go storage tools (apsoai/cli#471) ----------

const STORAGE_BUCKET = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const STORAGE_OPERATIONS = ["upload", "list", "download", "remove"];
const signedIn = (...operations) => ({ operations, condition: { type: "signed-in" } });
const folder = (claim, ...operations) => ({ operations, condition: { type: "folder", claim } });
/** The buckets of the leg storage-policies (features/510.feature). */
const POLICY_BUCKETS = [
  { name: "invoices", policies: [signedIn(...STORAGE_OPERATIONS)] },
  { name: "locked" },
  { name: "reports", policies: [signedIn("upload", "list")] },
  { name: "home", policies: [folder("sub", ...STORAGE_OPERATIONS)] },
  { name: "shared", policies: [folder("app_metadata.org_id", ...STORAGE_OPERATIONS)] },
  { name: "mixed", policies: [folder("sub", "list"), folder("app_metadata.org_id", "list")] },
  { name: "open", policies: [folder("sub", "list", "download"), signedIn("list", "download")] },
];
/** The bucket IDs of the stub by name. "invoices" has STORAGE_BUCKET. */
const STORAGE_BUCKET_IDS = Object.fromEntries(POLICY_BUCKETS.map(({ name }, index) => [name, STORAGE_BUCKET.replace(/a/g, "abcdef0"[index])]));
const STORAGE_ROOT = "/workspaces/11/services/22/environments/staging";
const V1 = "11111111-1111-4111-8111-111111111111";
const V2 = "22222222-2222-4222-8222-222222222222";
const MIB = 1048576;
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;

/**
 * A storage API in memory with the contract of docs/storage-api-contract.md in
 * apso-platform-server. It records each request. "state.fail" can answer a
 * request in place of the contract.
 */
async function storageStub(publicKey) {
  const state = {};
  state.reset = () => {
    Object.assign(state, { requests: [], files: [], grants: new Set(STORAGE_OPERATIONS), operators: {}, tenant: "default", fail: undefined, redirected: 0 });
  };
  /** Put a file with these versions (oldest first) in the bucket. */
  state.put = (name, versions, bucket = "invoices", mimeType = "application/octet-stream") => {
    const file = { id: crypto.randomUUID(), name, bucket, mimeType, versions: versions.map(([id, bytes]) => ({ id, bytes })) };
    state.files.push(file);
    return file;
  };
  state.reset();
  const answer = (req, body, res) => {
    const url = new URL(req.url, "http://stub");
    const send = (status, json) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(json));
    };
    const refuse = (status, code) => send(status, { statusCode: status, message: "refused", ...(code ? { code } : {}) });
    const [, tenant, rest] = /^\/workspaces\/11\/services\/22\/environments\/staging\/tenants\/([^/]+)\/storage\/buckets(.*)$/.exec(url.pathname) ?? [];
    if (!tenant) return refuse(404);
    const [, bucketId, objectPath] = /^\/([^/]+)\/objects(.*)$/.exec(rest) ?? [];
    const bucket = Object.keys(STORAGE_BUCKET_IDS).find((each) => STORAGE_BUCKET_IDS[each] === bucketId);
    const files = state.files.filter((f) => f.bucket === bucket);
    const link = /^\/[^/]+\/objects\/([^/]+)\/links$/.exec(rest);
    if (rest === "" || link) {
      // Operator routes: a platform session and the workspace header. An application token is refused.
      const status = state.operators[/^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1]] ?? 401;
      if (status !== 200) return refuse(status);
      if (req.headers["x-workspace-id"] !== "11") return refuse(403);
      if (tenant !== state.tenant) return refuse(404);
      if (!link) return send(200, { buckets: [{ id: STORAGE_BUCKET, name: "invoices" }] });
      const sent = JSON.parse(body.toString());
      const target = files.find((f) => f.id === link[1])?.versions.find((v) => v.id === sent.version);
      if (req.method !== "POST" || !target) return refuse(404);
      return send(200, { url: "https://apso.example/storage/links/opaque", expiresIn: sent.expiresIn });
    }
    const claims = access.applicationClaims(req.headers.authorization, publicKey);
    if (!claims) return refuse(401);
    if (claims.tenantId !== tenant || tenant !== state.tenant || !bucket) return refuse(404);
    const [, objectId, versionId] = /^\/([^/]+)(?:\/versions\/([^/]+)\/download)?$/.exec(objectPath) ?? [];
    const objectOf = (f) => ({ id: f.id, name: f.name, versionId: f.versions.at(-1).id, size: f.versions.at(-1).bytes.length, mimeType: f.mimeType, versionCount: f.versions.length });
    const query = url.searchParams;
    if (req.method === "POST" && !objectId) {
      if (!state.grants.has("upload")) return refuse(403);
      const bad = req.headers["content-type"] !== "application/octet-stream" || Number(req.headers["x-file-size"]) !== body.length || !UUID.test(req.headers["x-upload-attempt-id"] ?? "") || !req.headers["x-file-content-type"] || !query.get("name");
      if (bad) return refuse(400);
      const version = { id: crypto.randomUUID(), bytes: body };
      let file = files.find((f) => f.name === query.get("name"));
      if (file) file.versions.push(version);
      else file = state.put(query.get("name"), [[version.id, body]], bucket, req.headers["x-file-content-type"]);
      return send(200, { object: { id: file.id, name: file.name, versionId: version.id, size: body.length, mimeType: file.mimeType } });
    }
    if (req.method === "GET" && !objectId) {
      if (!state.grants.has("list")) return refuse(403);
      const found = files.filter((f) => f.versions.length > 0 && f.name.includes(query.get("filter") ?? ""));
      const start = query.has("cursor") ? Number(Buffer.from(query.get("cursor"), "base64url").toString()) : 0;
      const end = start + Number(query.get("limit") ?? 50);
      const page = found.slice(start, end).map(objectOf);
      const hasMore = end < found.length;
      return send(200, { objects: page, count: found.length, hasMore, nextCursor: hasMore ? Buffer.from(String(end)).toString("base64url") : null });
    }
    const file = files.find((f) => f.id === objectId);
    if (req.method === "GET" && !versionId) return file?.versions.length > 0 ? send(200, { object: objectOf(file) }) : refuse(404);
    if (req.method === "GET") {
      const version = file?.versions.find((v) => v.id === versionId);
      if (!version) return refuse(404);
      if (!state.grants.has("download")) return refuse(403);
      res.writeHead(200, { "content-type": file.mimeType, "content-length": version.bytes.length });
      return res.end(version.bytes);
    }
    if (req.method === "DELETE") {
      const at = file ? file.versions.findIndex((v) => v.id === query.get("version")) : -1;
      if (at < 0) return refuse(404);
      if (!state.grants.has("remove")) return refuse(403);
      file.versions.splice(at, 1);
      return send(200, { success: true });
    }
    return refuse(404);
  };
  const server = http.createServer((req, res) => {
    if (req.url === "/redirected") {
      state.redirected += 1;
      return res.end("{}");
    }
    const record = { method: req.method, url: req.url, headers: req.headers, at: Date.now(), body: "" };
    state.requests.push(record);
    if (state.fail?.(req, res)) return undefined;
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("error", () => {});
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      record.body = body.length < 4096 ? body.toString("latin1") : "";
      answer(req, body, res);
    });
    return undefined;
  });
  const port = await freePort();
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { state, url: "http://127.0.0.1:" + port, close: () => server.close() };
}

/** tools/list with each header as its own line, so a header can occur two times. */
const rawToolList = (base, headers) =>
  new Promise((resolve, reject) => {
    const req = http.request(base + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode, tools: res.statusCode === 200 ? JSON.parse(text).result.tools.map((tool) => tool.name) : [] }));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  });

const DOCUMENT = { name: "Document", created_at: true, updated_at: true, fields: [{ name: "title", type: "text" }] };
const scopedDocument = (scopeBy, extra = {}) => ({ ...DOCUMENT, scopeBy, fields: [...DOCUMENT.fields, { name: scopeBy, type: "text" }], ...extra });
const storageSchema = (entity, storage = { buckets: POLICY_BUCKETS.slice(0, 1) }) => ({ entities: [entity], relationships: [], storage: storage ?? undefined });

/**
 * MCP calls to a Go service with storage. getServer gives the service at the
 * time of the call. Each result goes in texts, for the secret checks.
 */
function storageCalls(getServer, state, usual, texts = []) {
  const names = async (headers = usual, address = "/mcp") => {
    const client = await mcpClient(getServer().base + address, headers);
    try {
      return (await client.listTools()).tools.map((tool) => tool.name).sort();
    } finally {
      await client.close();
    }
  };
  /** One tool call: its text, its JSON and the requests the stub received for it. */
  const use = async (tool, args, headers = usual, address = "/mcp") => {
    const client = await mcpClient(getServer().base + address, headers);
    const before = state.requests.length;
    try {
      const result = await client.callTool({ name: tool, arguments: args });
      const text = result.content?.[0]?.text ?? "";
      texts.push(JSON.stringify(result));
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { isError: result.isError === true, items: result.content.length, text, json, requests: state.requests.slice(before) };
    } catch (error) {
      texts.push(String(error));
      return { isError: true, refused: true, text: String(error), requests: state.requests.slice(before) };
    } finally {
      await client.close();
    }
  };
  return { names, use };
}

async function goStorageMcp(name, p, boot, project) {
  const t = checker(name);
  const service = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pem = (pair) => pair.privateKey.export({ type: "pkcs8", format: "pem" });
  const signingKey = pem(service);
  const stub = await storageStub(service.publicKey);
  const { state } = stub;
  const config = (over = {}) => JSON.stringify({ apiUrl: stub.url, workspaceId: "11", serviceId: "22", environment: "staging", buckets: { invoices: STORAGE_BUCKET }, ...over });
  const settings = (over = {}) => ({ APSO_API_KEY: KEY, APSO_STORAGE_CONFIG: config(), APSO_STORAGE_SIGNING_KEY: signingKey, ...over });
  const user = (tenant) => {
    const claims = { ...p.claims(tenant), sub: "user_1" };
    return { authorization: "Bearer " + mint(claims, p.signWith) };
  };
  const one = user("org_a");
  const operator = (token) => ({ ...one, "x-apso-operator-token": token });
  const FILE_TOOLS = ["delete_file", "download_file", "list_files", "upload_file"];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const show = (value) => JSON.stringify(value)?.slice(0, 400);
  // Everything a caller or an operator of the service can read, for the secret checks.
  const texts = [];
  let server;
  const restart = async (env) => {
    if (server) texts.push(server.log());
    server = await boot(env);
  };
  const { names, use } = storageCalls(() => server, state, one, texts);
  const bucket = "invoices";
  const upload = (bytes, over = {}) => ({ bucket, name: "a.bin", mimeType: "application/octet-stream", contentBase64: Buffer.from(bytes).toString("base64"), attemptId: crypto.randomUUID(), ...over });
  const ids = (file, version = file.versions[0].id) => ({ bucket, objectId: file.id, versionId: version });
  const failed = (label, result, text, count) =>
    t.assert(label, result.isError && !result.refused && result.text.includes(text) && (count === undefined || result.requests.length === count), show({ text: result.text, requests: result.requests.length }));
  const generated = () =>
    ["autogen", "cmd"].flatMap((folder) => fs.readdirSync(path.join(project, folder), { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"));
  const file = (relative) => path.join(project, relative);
  const read = (relative) => fs.readFileSync(file(relative), "utf8");
  const build = () => sh("go", ["build", "-o", "bin/server", "./cmd"], { cwd: project });

  try {
    // ----- no entity has mcp -----
    await restart(settings());
    t.assert("[R21] [471.1] /mcp lists the four file tools", same(await names(), FILE_TOOLS), show(await names()));
    const up = await use("upload_file", upload([0, 255, 16]));
    const object = up.json?.object ?? {};
    t.assert("[R6] [471.1] an upload returns the object ID, the version ID and size 3", !up.isError && UUID.test(object.id) && UUID.test(object.versionId) && object.size === 3 && up.items === 1, up.text);
    const listed = await use("list_files", { bucket });
    t.assert("[R6] [471.1] the list has the file and its version", listed.json?.objects?.[0]?.name === "a.bin" && listed.json.objects[0].versionId === object.versionId, listed.text);
    const down = await use("download_file", { bucket, objectId: object.id, versionId: object.versionId });
    t.assert("[R6] [471.1] the download returns the same bytes and type", down.json?.contentBase64 === Buffer.from([0, 255, 16]).toString("base64") && down.json.mimeType === "application/octet-stream", down.text);
    const prefix = STORAGE_ROOT + "/tenants/default/storage/buckets/" + STORAGE_BUCKET + "/";
    t.assert("[R6] [471.1] each request is under the tenant default and the bucket", state.requests.length === 3 && state.requests.every((r) => r.url.startsWith(prefix)), show(state.requests.map((r) => r.url)));
    const uploadHeaders = up.requests[0]?.headers ?? {};
    t.assert("[R6] [471.1] the upload sends the contract headers", uploadHeaders["content-type"] === "application/octet-stream" && uploadHeaders["x-file-size"] === "3" && UUID.test(uploadHeaders["x-upload-attempt-id"]), show(uploadHeaders));

    // The application token.
    const sent = listed.requests[0];
    const claims = access.applicationClaims(sent.headers.authorization, service.publicKey);
    t.assert("[R6] [471.18] the service signs an ES256 application token", Boolean(claims), show(claims));
    t.assert("[R6] [471.18] the token names the service, the user and the tenant", claims?.iss === "apso:service:22:staging" && claims.aud === "apso-storage" && claims.sub === "user_1" && claims.tenantId === "default", show(claims));
    t.assert("[R6] [471.18] the token expires in 60 seconds or less", claims?.exp * 1000 - sent.at <= 60_000 && !("iat" in claims) && !("nbf" in claims), show(claims));
    t.assert("[R25] [471.18] no request contains the sign-in token", state.requests.every((r) => !JSON.stringify(r).includes(one.authorization.slice("Bearer ".length))));

    for (const [tool, grant] of [["upload_file", "upload"], ["list_files", "list"], ["download_file", "download"], ["delete_file", "remove"]]) {
      state.reset();
      const target = state.put("a.bin", [[V1, Buffer.from("one")]]);
      state.grants.delete(grant);
      const args = { upload_file: upload("two"), list_files: { bucket } }[tool] ?? ids(target);
      failed("[R6] [471.2] " + tool + " without the grant " + grant, await use(tool, args), "HTTP 403", 1);
      t.assert("[R6] [471.2] " + tool + " changes no file", state.files.length === 1 && target.versions.length === 1);
    }

    for (const argument of ["tenant", "workspace", "service", "environment"]) failed("[R6] [471.3] the argument " + argument + " is refused", await use("list_files", { bucket, [argument]: "org_a" }, user("org_b")), argument, 0);

    // Versions.
    state.reset();
    const versions = state.put("a.bin", [[V1, Buffer.from("one")], [V2, Buffer.from("two")]]);
    const first = await use("download_file", ids(versions, V1));
    t.assert("[R6] [471.16] the download returns the selected version", Buffer.from(first.json?.contentBase64 ?? "", "base64").toString() === "one", first.text);
    for (const [label, args] of [["no versionId", { bucket, objectId: versions.id }], ["all", ids(versions, "all")], ["../x", ids(versions, "../x")]])
      failed("[R6] [471.7] a delete with " + label, await use("delete_file", args), "versionId", 0);
    const deleted = await use("delete_file", ids(versions, V1));
    t.assert("[R6] [471.7] a delete removes only the selected version", !deleted.isError && same(versions.versions.map((v) => v.id), [V2]) && deleted.requests[0]?.url.endsWith("?version=" + V1), show(deleted.requests[0]?.url));
    const left = await use("download_file", ids(versions, V2));
    t.assert("[R6] [471.7] the other version is still available", Buffer.from(left.json?.contentBase64 ?? "", "base64").toString() === "two", left.text);

    // Arguments and pages.
    for (const [tool, args, argument] of [
      ...[0, 1.5, 1001, "5"].map((limit) => ["list_files", { bucket, limit }, "limit"]),
      ["list_files", { bucket: "payroll" }, "bucket"],
      ["list_files", { bucket, cursor: 1 }, "cursor"],
      ["upload_file", upload("x", { attemptId: "attempt" }), "attemptId"],
      ...["../a.bin", "a//b", "a\\b", "a%2fb", "a\nb", ""].map((bad) => ["upload_file", upload("x", { name: bad }), "name"]),
      ["upload_file", upload("x", { mimeType: "text/plain; charset=utf-8" }), "mimeType"],
      ...["not base64", "eA", "eB==", "eHh4\neHh4"].map((contentBase64) => ["upload_file", upload("x", { contentBase64 }), "contentBase64"]),
      ["download_file", { ...ids(versions, V2), objectId: V1.replace(/1/g, "A") }, "objectId"],
    ])
      failed("[R6] [471.21] " + tool + " refuses " + argument + " " + show(args[argument]).slice(0, 40), await use(tool, args), argument + " must be ", 0);
    state.reset();
    for (const each of ["a.bin", "ab.bin", "c.bin"]) state.put(each, [[crypto.randomUUID(), Buffer.from(each)]]);
    const page = await use("list_files", { bucket, filter: "a", limit: 1 });
    const pageQuery = new URL(page.requests[0]?.url ?? "/", stub.url).searchParams;
    t.assert("[R6] [471.22] the platform receives the limit and the filter", pageQuery.get("limit") === "1" && pageQuery.get("filter") === "a" && !pageQuery.has("cursor"), String(pageQuery));
    t.assert("[R6] [471.22] the first page has one file and a cursor", page.json?.objects?.length === 1 && page.json.hasMore === true && Boolean(page.json.nextCursor), page.text);
    const next = await use("list_files", { bucket, filter: "a", limit: 1, cursor: page.json?.nextCursor });
    t.assert("[R6] [471.22] the next page has the other file", next.json?.objects?.length === 1 && next.json.objects[0].name !== page.json?.objects?.[0]?.name && next.json.hasMore === false, next.text);

    // Transfers that cannot complete.
    state.reset();
    const full = crypto.randomBytes(MIB);
    const fullUp = await use("upload_file", upload(full));
    t.assert("[R6] [471.14] a file of 1048576 bytes uploads", !fullUp.isError && fullUp.json?.object?.size === MIB, fullUp.text.slice(0, 200));
    const fullDown = await use("download_file", { bucket, objectId: fullUp.json?.object?.id, versionId: fullUp.json?.object?.versionId });
    t.assert("[R6] [471.14] a file of 1048576 bytes downloads", Buffer.from(fullDown.json?.contentBase64 ?? "", "base64").equals(full), fullDown.text.slice(0, 200));
    const empty = await use("upload_file", upload("", { name: "empty.bin" }));
    t.assert("[R6] [471.14] a file of 0 bytes uploads", empty.json?.object?.size === 0, empty.text);
    failed("[R6] [471.14] an upload of 1048577 bytes is refused", await use("upload_file", upload(Buffer.alloc(MIB + 1))), "contentBase64", 0);
    const large = state.put("large.bin", [[V1, Buffer.alloc(MIB + 1)]]);
    failed("[R6] [471.14] a download of 1048577 bytes is refused", await use("download_file", ids(large)), "1 MiB");
    const small = state.put("small.bin", [[V2, Buffer.from("SMALLFILE")]]);
    state.fail = (_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.write(Buffer.alloc(MIB));
      return res.end(Buffer.alloc(1));
    };
    failed("[R6] [471.14] a large download with no Content-Length is refused", await use("download_file", ids(small)), "1 MiB");
    state.fail = (_req, res) => {
      res.writeHead(403, { "content-type": "application/json" });
      return res.end(JSON.stringify({ statusCode: 403, message: "internal detail", code: "STORAGE_DISABLED" }));
    };
    const disabled = await use("upload_file", upload("x"));
    t.assert("[R6] [471.14] a platform error gives the status and the code only", disabled.isError && disabled.text === "Storage returned HTTP 403 (STORAGE_DISABLED).", disabled.text);
    state.fail = (_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": 9 });
      res.write("SMALL");
      setTimeout(() => res.destroy(), 50);
      return true;
    };
    const short = await use("download_file", ids(small));
    t.assert("[R6] [471.14] a short download is an error with no content", short.isError && short.text === "Storage request failed.", short.text);
    state.fail = (_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-encoding": "gzip" });
      return res.end("SMALLFILE");
    };
    failed("[R6] [471.14] an encoded download is refused", await use("download_file", ids(small)), "Storage request failed.", 1);
    state.fail = (req) => {
      req.socket.destroy();
      return true;
    };
    failed("[R6] [471.14] a closed connection sends the upload one time", await use("upload_file", upload("x")), "Storage request failed.", 1);
    failed("[R6] [471.14] a closed connection sends the list one time", await use("list_files", { bucket }), "Storage request failed.", 1);
    state.fail = (_req, res) => {
      res.writeHead(307, { location: stub.url + "/redirected" });
      return res.end();
    };
    for (const [tool, args] of [["upload_file", upload("x")], ["list_files", { bucket }], ["download_file", ids(small)]]) failed("[R6] [471.14] " + tool + " does not follow a redirect", await use(tool, args), "HTTP 307", 1);
    t.assert("[R6] [471.14] the redirect target receives no request", state.redirected === 0);

    // Another service's key, and a second bucket that .apsorc does not declare.
    state.reset();
    await restart(settings({ APSO_STORAGE_SIGNING_KEY: pem(crypto.generateKeyPairSync("ec", { namedCurve: "P-256" })) }));
    failed("[R6] [471.3] the key of another service is refused", await use("list_files", { bucket }), "HTTP 401", 1);
    await restart(settings({ APSO_STORAGE_CONFIG: config({ buckets: { payroll: V1, invoices: STORAGE_BUCKET } }) }));
    const client = await mcpClient(server.base + "/mcp", one);
    const enums = (await client.listTools()).tools.map((tool) => tool.inputSchema.properties.bucket.enum);
    await client.close();
    t.assert("[R21] [471.20] the bucket enum has the declared bucket only", enums.length === 4 && enums.every((each) => same(each, ["invoices"])), show(enums));
    failed("[R6] [471.20] a bucket that is not declared is refused", await use("list_files", { bucket: "payroll" }), "bucket", 0);
    await restart(settings({ APSO_STORAGE_CONFIG: config({ buckets: { payroll: V1 } }) }));
    t.assert("[R21] [471.20] no declared bucket gives no storage tool", same(await names(), []), show(await names()));

    // Regeneration.
    const storageGo = read("autogen/routes/storage.go");
    generate(project, p.auth, p.schema);
    t.assert("[R21] [471.8] a second generate keeps one MountMCP call", read("cmd/main.go").split("routes.MountMCP").length === 2);
    t.assert("[R21] [471.8] a second generate writes the same storage.go", read("autogen/routes/storage.go") === storageGo);
    await restart(settings());
    t.assert("[R21] [471.8] the restarted service lists the same tools", same(await names(), FILE_TOOLS));

    // The storage tools go away with the declaration.
    generate(project, p.auth, storageSchema(p.schema.entities[0], null));
    t.assert("[R21] [471.15] storage.go and mcp.go are removed", !fs.existsSync(file("autogen/routes/storage.go")) && !fs.existsSync(file("autogen/routes/mcp.go")));
    t.assert("[R21] [471.15] cmd/main.go has no MountMCP call", !read("cmd/main.go").includes("routes.MountMCP"));
    t.assert("[R21] [471.15] the service builds", spawnSync("go", ["build", "./..."], { cwd: project }).status === 0);

    // ----- an entity has mcp -----
    generate(project, p.auth, storageSchema(scopedDocument("organizationId", { mcp: true })));
    // Test fixture: log the header names each entity route receives.
    const main = read("cmd/main.go");
    fs.writeFileSync(file("cmd/route_headers.go"), 'package main\n\nimport (\n\t"fmt"\n\t"sort"\n\t"strings"\n\n\t"github.com/gin-gonic/gin"\n)\n\nfunc logRouteHeaders(c *gin.Context) {\n\tnames := []string{}\n\tfor name := range c.Request.Header {\n\t\tnames = append(names, strings.ToLower(name))\n\t}\n\tsort.Strings(names)\n\tfmt.Println("route-headers " + strings.Join(names, ","))\n}\n');
    fs.writeFileSync(file("cmd/main.go"), main.replace("routes.RegisterAllRoutes(api, db)", "api.Use(logRouteHeaders)\n\troutes.RegisterAllRoutes(api, db)"));
    build();
    state.reset();
    await restart(settings());
    const ENTITY_TOOLS = ["create_document", "delete_document", "get_document", "list_documents", "update_document"];
    const all = [...ENTITY_TOOLS, ...FILE_TOOLS].sort();
    const linked = [...all, "create_file_link"].sort();

    // Operators.
    t.assert("[R21] [471.4] no operator token, no create_file_link", same(await names(), all), show(await names()));
    t.assert("[R21] [471.4] no operator token, no operator request", state.requests.length === 0);
    for (const status of [401, 403, 404, 503]) {
      state.operators = { "operator-token": status };
      t.assert("[R21] [471.4] the platform answers " + status + ", no create_file_link", same(await names(operator("operator-token")), all));
    }
    state.fail = (req) => !req.url.includes("/objects");
    const started = Date.now();
    const slow = await rawToolList(server.base, operator("operator-token"));
    const waited = Date.now() - started;
    t.assert("[R21] [471.4] the platform does not answer in 5 seconds, no create_file_link", same(slow.tools.sort(), all) && waited >= 4500 && waited < 9000, waited + " ms " + show(slow));
    state.fail = undefined;
    state.requests = [];
    state.operators = { "operator-token": 200 };
    t.assert("[R21] [471.4] one permitted token gives create_file_link", (await rawToolList(server.base, operator("operator-token"))).tools.includes("create_file_link") && state.requests.length === 1, show(state.requests.map((r) => r.url)));
    state.requests = [];
    for (const [label, value] of [["two headers", ["operator-token", "operator-token"]], ["a comma", "operator-token,operator-token"], ["a space", "operator token"], ["8193 bytes", "a".repeat(8193)], ["no value", ""]]) {
      const answered = await rawToolList(server.base, operator(value));
      t.assert("[R21] [471.4] " + label + ": the operator token is ignored", answered.status === 200 && same(answered.tools.sort(), all) && state.requests.length === 0, show(answered));
    }
    state.operators = { "operator-token": 403 };
    const target = state.put("a.bin", [[V1, Buffer.from("one")]]);
    const refused = await use("create_file_link", ids(target), operator("operator-token"));
    t.assert("[R21] [471.4] a refused operator cannot call create_file_link", refused.isError && refused.requests.length > 0 && refused.requests.every((r) => !r.url.endsWith("/links")), show(refused));

    const SECRET = "operator-secret";
    state.operators = { [SECRET]: 200 };
    state.requests = [];
    t.assert("[R21] [471.5] a permitted operator gets create_file_link", same(await names(operator(SECRET)), linked));
    const link = await use("create_file_link", { ...ids(target), expiresIn: 600 }, operator(SECRET));
    t.assert("[R6] [471.5] the link result has the URL and the lifetime", !link.isError && link.json?.url?.startsWith("https://") && link.json.expiresIn === 600, link.text);
    const links = state.requests.filter((r) => r.url.endsWith("/links"));
    t.assert("[R6] [471.5] the platform receives one link request with the operator session", links.length === 1 && links[0].headers.authorization === "Bearer " + SECRET && same(JSON.parse(links[0].body), { expiresIn: 600, version: V1 }), show(links));
    t.assert("[R6] [471.5] each operator request names the workspace", state.requests.length > 1 && state.requests.every((r) => r.headers["x-workspace-id"] === "11" && r.url.startsWith(STORAGE_ROOT + "/tenants/default/storage/buckets")), show(state.requests.map((r) => r.url)));
    const usual = await use("create_file_link", ids(target), operator(SECRET));
    t.assert("[R6] [471.5] the default lifetime is 3600 seconds", usual.json?.expiresIn === 3600, usual.text);
    failed("[R6] [471.5] a lifetime of 604801 seconds is refused", await use("create_file_link", { ...ids(target), expiresIn: 604801 }, operator(SECRET)), "expiresIn must be ");
    state.fail = (req, res) => {
      if (!req.url.endsWith("/links")) return false;
      res.writeHead(403).end();
      return true;
    };
    failed("[R6] [471.5] the platform can refuse the link after the list", await use("create_file_link", ids(target), operator(SECRET)), "HTTP 403");
    state.fail = undefined;

    const entityCall = await use("list_documents", {}, operator(SECRET));
    t.assert("[R23] [471.6] an entity tool operates with an operator token", !entityCall.isError && same(entityCall.json, []), entityCall.text);
    const routeHeaders = server.log().split("\n").filter((line) => line.startsWith("route-headers "));
    t.assert("[R25] [471.6] the entity route does not receive the operator header", routeHeaders.length > 0 && routeHeaders.every((line) => line.includes("authorization") && !line.includes("operator")), show(routeHeaders));
    const environment = sh("ps", ["eww", "-p", String(server.child.pid)]);
    t.assert("[R25] [471.6] the service environment does not contain the operator token", environment.includes("APSO_STORAGE_CONFIG") && !environment.includes(SECRET));
    t.assert("[R25] [471.6] the files, the log and the results do not contain the operator token", ![...generated(), ...texts, server.log()].some((text) => text.includes(SECRET)));
    t.assert("[R21] [471.6] the next list with no operator token has no create_file_link", same(await names(), all));

    // Service callers.
    state.requests = [];
    t.assert("[R29] [471.10] /mcp/internal lists the entity tools only", same(await names(key(KEY), "/mcp/internal"), ENTITY_TOOLS), show(await names(key(KEY), "/mcp/internal")));
    const internal = await use("list_files", { bucket }, key(KEY), "/mcp/internal");
    t.assert("[R29] [471.10] /mcp/internal cannot call a storage tool", internal.isError && internal.requests.length === 0, show(internal));
    state.operators = { [SECRET]: 200 };
    t.assert("[R29] [471.10] an operator token gives no storage tool on /mcp/internal", same(await names({ ...key(KEY), "x-apso-operator-token": SECRET }, "/mcp/internal"), ENTITY_TOOLS) && state.requests.length === 0);
    t.assert("[R22] [471.10] /mcp with no credential is a 401", (await mcpList(server.base + "/mcp")).status === 401);

    // Configuration that is not valid.
    const secp = pem(crypto.generateKeyPairSync("ec", { namedCurve: "secp384r1" }));
    for (const [label, over, variable, secret] of [
      ["no APSO_STORAGE_CONFIG", { APSO_STORAGE_CONFIG: undefined }, "APSO_STORAGE_CONFIG"],
      ["invalid JSON", { APSO_STORAGE_CONFIG: '{"apiUrl": hidden-value' }, "APSO_STORAGE_CONFIG", "hidden-value"],
      ["HTTP to another host", { APSO_STORAGE_CONFIG: config({ apiUrl: "http://example.org" }) }, "APSO_STORAGE_CONFIG", "example.org"],
      ["an apiUrl with a path", { APSO_STORAGE_CONFIG: config({ apiUrl: "https://example.org/v1" }) }, "APSO_STORAGE_CONFIG", "example.org"],
      ["an apiUrl with an empty query", { APSO_STORAGE_CONFIG: config({ apiUrl: "https://example.org?" }) }, "APSO_STORAGE_CONFIG", "example.org"],
      ["one bucket ID that is not a UUID", { APSO_STORAGE_CONFIG: config({ buckets: { invoices: STORAGE_BUCKET, payroll: "hidden-value" } }) }, "APSO_STORAGE_CONFIG", "hidden-value"],
      ["no signing key", { APSO_STORAGE_SIGNING_KEY: undefined }, "APSO_STORAGE_SIGNING_KEY"],
      ["a P-384 signing key", { APSO_STORAGE_SIGNING_KEY: secp }, "APSO_STORAGE_SIGNING_KEY", secp.split("\n")[1]],
    ]) {
      await restart(settings(over));
      const answered = await use("list_documents", {});
      const lines = server.log().split("\n").filter((line) => line.includes("APSO_STORAGE_"));
      t.assert("[R21] [471.11] " + label + ": the entity tools only", same(await names(), ENTITY_TOOLS));
      t.assert("[R23] [471.11] " + label + ": an entity tool succeeds", !answered.isError, answered.text);
      t.assert("[R25] [471.11] " + label + ": one log line names " + variable, lines.length === 1 && lines[0].includes(variable) && !lines[0].includes(variable === "APSO_STORAGE_CONFIG" ? "APSO_STORAGE_SIGNING_KEY" : "APSO_STORAGE_CONFIG") && !(secret && server.log().includes(secret)), show(lines));
    }
    state.reset();
    await restart(settings({ APSO_STORAGE_CONFIG: config({ apiUrl: stub.url + "/" }) }));
    const slash = await use("list_files", { bucket });
    t.assert("[R6] [471.11] an apiUrl with one slash at the end is valid", !slash.isError && slash.requests[0]?.url.startsWith(STORAGE_ROOT), slash.text);

    // A hand-written tool with a storage tool name.
    fs.writeFileSync(file("cmd/custom_tool.go"), 'package main\n\nimport (\n\t"encoding/json"\n\n\t"app/autogen/routes"\n)\n\nfunc init() {\n\troutes.RegisterMCPTool(routes.MCPTool{Name: "upload_file", Method: "GET", Path: "/documents", InputSchema: json.RawMessage("{\\"type\\":\\"object\\"}")})\n}\n');
    build();
    for (const [label, over] of [["with", {}], ["without", { APSO_STORAGE_CONFIG: undefined }]]) {
      const error = await boot(settings(over)).then(() => "the service started", String);
      t.assert("[R21] [471.19] startup fails " + label + " APSO_STORAGE_CONFIG", error.includes("did not start") && error.includes("upload_file"), error.slice(0, 300));
    }
    fs.rmSync(file("cmd/custom_tool.go"));

    // Storage goes away and the entity tools stay.
    for (const [id, storage] of [["471.15", null], ["471.9", null], ["471.9", { buckets: [] }]]) {
      generate(project, p.auth, storageSchema(scopedDocument("organizationId", { mcp: true }), storage));
      t.assert("[R21] [" + id + "] there is no storage.go", !fs.existsSync(file("autogen/routes/storage.go")));
      await restart(settings());
      t.assert("[R21] [" + id + "] /mcp lists the entity tools only", same(await names(), ENTITY_TOOLS));
      const kept = await use("list_documents", {});
      t.assert("[R23] [" + id + "] an entity tool succeeds", !kept.isError, kept.text);
    }
    fs.rmSync(file("cmd/route_headers.go"));
    fs.writeFileSync(file("cmd/main.go"), read("cmd/main.go").replace("api.Use(logRouteHeaders)\n\t", ""));

    // A user with no tenant claim uses the same tenant.
    for (const [label, entity] of [["scopeBy organizationId", scopedDocument("organizationId")], ["scopeBy userId", scopedDocument("userId")], ["no scopeBy", DOCUMENT]]) {
      generate(project, p.auth, storageSchema(entity));
      state.reset();
      await restart(settings());
      const usualTenant = await use("list_files", { bucket }, user(undefined));
      t.assert("[R6] [471.17] " + label + ": the tenant is default", !usualTenant.isError && usualTenant.requests.length === 1 && usualTenant.requests[0].url.includes("/tenants/default/"), show({ text: usualTenant.text, urls: usualTenant.requests.map((r) => r.url) }));
    }

    const keyLines = signingKey.split("\n").filter((line) => line && !line.startsWith("-----"));
    t.assert("[R25] [471.18] no file, log line or result contains the signing key", ![...generated(), ...texts, server.log()].some((text) => keyLines.some((line) => text.includes(line))));
    t.assert("[R25] [471.18] no log line or result contains an application token", !texts.some((text) => text.includes("ApsoApplication")));
  } finally {
    stub.close();
  }
  return t.failures;
}

// ---------- Go storage policies (apsoai/cli#510) ----------

/** Runs "apso test access --json" in the project; undefined lines when it printed no result. */
function accessCommand(project, db) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("APSO_") && k !== "AWS_LAMBDA_FUNCTION_NAME"));
  const run = spawnSync(CLI, ["test", "access", "--json"], {
    cwd: project,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    // The command must replace these two storage values with its own.
    env: { ...env, DATABASE_URL: `${PG}/${db}?sslmode=disable`, DATABASE_SYNC: "true", GIN_MODE: "release", APSO_STORAGE_CONFIG: "of the shell", APSO_STORAGE_SIGNING_KEY: "of the shell" },
  });
  let result;
  try {
    result = JSON.parse(run.stdout.trim().split("\n").at(-1));
  } catch {
    result = undefined;
  }
  const outcome = (id) => result?.lines.find((line) => line.id === id)?.result;
  return { status: run.status, outcome, shown: JSON.stringify({ steps: result?.steps, failures: result?.failures, stderr: run.stderr }).slice(0, 1500) };
}

async function goStoragePolicies(name, p, boot, project) {
  const t = checker(name);
  const service = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const stub = await storageStub(service.publicKey);
  const { state } = stub;
  /** A signed-in user with this subject; org is the value of app_metadata.org_id. */
  const user = (sub, org) => ({ authorization: "Bearer " + mint({ ...p.claims(org), sub }, p.signWith) });
  const [userA, userB, userC] = [user("user_a", "org_1"), user("user_b", "org_2"), user("user_c", "org_1")];
  let server;
  const { names, use } = storageCalls(() => server, state, userA);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const show = (value) => JSON.stringify(value)?.slice(0, 600);
  const TOOLS = [["upload_file", "upload"], ["list_files", "list"], ["download_file", "download"], ["delete_file", "remove"]];
  const BYTES = Buffer.from([0, 255, 16]);
  const upload = (bucket, fileName) => ({ bucket, name: fileName, mimeType: "application/octet-stream", contentBase64: BYTES.toString("base64"), attemptId: crypto.randomUUID() });
  const ids = (file) => ({ bucket: file.bucket, objectId: file.id, versionId: file.versions[0]?.id });
  const put = (bucket, fileName) => state.put(fileName, [[crypto.randomUUID(), BYTES]], bucket);
  const argsFor = (tool, file) => ({ upload_file: upload(file.bucket, file.name), list_files: { bucket: file.bucket } }[tool] ?? ids(file));
  const uploaded = (result) => state.files.find((f) => f.id === result.json?.object?.id) ?? { bucket: "absent", id: V1, versions: [{ id: V1 }] };
  const listedNames = (result) => result.json?.objects?.map((object) => object.name);
  const seen = (result) => show({ text: result.text, requests: result.requests.map((r) => r.method + " " + r.url) });
  const works = (label, result) => t.assert(label, !result.isError, seen(result));
  const lists = (label, result, expected) => t.assert(label, !result.isError && same(listedNames(result), expected), seen(result));
  const downloads = (label, result) => t.assert(label, !result.isError && result.json?.contentBase64 === BYTES.toString("base64"), seen(result));
  /** A refusal by the policies. file is set when the call can send one lookup of that file. */
  const refused = (label, result, operation, file) => {
    const requests = result.requests.map((r) => r.method + " " + r.url);
    const lookup = file && ["GET " + STORAGE_ROOT + "/tenants/default/storage/buckets/" + STORAGE_BUCKET_IDS[file.bucket] + "/objects/" + file.id];
    t.assert(label, result.isError && !result.refused && result.text.includes("do not permit " + operation + " for this user") && same(requests, lookup ?? []), seen(result));
  };
  const accessDb = `auth_smoke_go_storage_access_${process.pid}`;

  try {
    server = await boot({
      APSO_API_KEY: KEY,
      APSO_STORAGE_CONFIG: JSON.stringify({ apiUrl: stub.url, workspaceId: "11", serviceId: "22", environment: "staging", buckets: STORAGE_BUCKET_IDS }),
      APSO_STORAGE_SIGNING_KEY: service.privateKey.export({ type: "pkcs8", format: "pem" }),
    });

    // A bucket with no policy.
    const locked = put("locked", "a.bin");
    for (const [tool, operation] of TOOLS) {
      const result = await use(tool, argsFor(tool, locked));
      refused("[R36] [510.1] " + tool + " is refused with no request", result, operation);
      t.assert("[R36] [510.1] the refusal of " + tool + " names the bucket", result.text.includes('"locked"'), result.text);
    }
    t.assert("[R36] [510.1] the file keeps its version", locked.versions.length === 1 && state.files.length === 1);

    // A policy for any signed-in user.
    state.reset();
    const up = await use("upload_file", upload("invoices", "a.bin"));
    const object = up.json?.object ?? {};
    t.assert("[R37] [510.2] an upload returns the object ID, the version ID and size 3", !up.isError && UUID.test(object.id) && UUID.test(object.versionId) && object.size === 3, up.text);
    const shared = await use("list_files", { bucket: "invoices" }, userB);
    t.assert("[R37] [510.2] another user lists the file and its version", same(listedNames(shared), ["a.bin"]) && shared.json.objects[0].versionId === object.versionId, seen(shared));
    const invoice = uploaded(up);
    downloads("[R37] [510.2] another user downloads the bytes", await use("download_file", ids(invoice), userB));
    works("[R37] [510.2] another user deletes the version", await use("delete_file", ids(invoice), userB));
    t.assert("[R37] [510.2] the stub has no version of the file", invoice.versions.length === 0);

    // An operation that no policy names.
    state.reset();
    const report = put("reports", "a.bin");
    for (const [tool, operation] of TOOLS.slice(2)) {
      refused("[R36] [510.3] " + tool + " is refused with no request", await use(tool, ids(report)), operation);
      lists("[R37] [510.3] the file stays in the list after " + tool, await use("list_files", { bucket: "reports" }), ["a.bin"]);
    }

    // The folder of the user.
    state.reset();
    const mine = await use("upload_file", upload("home", "user_a/docs/a.bin"));
    works("[R38] [510.4] a user uploads to its folder", mine);
    lists("[R38] [510.4] the list has the file", await use("list_files", { bucket: "home" }), ["user_a/docs/a.bin"]);
    const doc = uploaded(mine);
    downloads("[R38] [510.4] the user downloads the bytes", await use("download_file", ids(doc)));
    works("[R38] [510.4] the user deletes the version", await use("delete_file", ids(doc)));
    t.assert("[R38] [510.4] the stub has no version of the file", doc.versions.length === 0);

    // The folder of another user.
    state.reset();
    const theirs = put("home", "user_b/b.bin");
    const attempts = [];
    for (const [tool, args, operation, lookup] of [
      ["upload_file", upload("home", "user_b/x.bin"), "upload"],
      ["download_file", ids(theirs), "download", theirs],
      ["delete_file", ids(theirs), "remove", theirs],
    ]) {
      const result = await use(tool, args);
      attempts.push(result.text);
      refused("[R38] [510.5] " + tool + " in the folder of another user is refused", result, operation, lookup);
    }
    t.assert("[R38] [510.5] no result contains the name of the folder", !attempts.some((text) => text.includes("user_b")), show(attempts));
    t.assert("[R38] [510.5] the file keeps its version", theirs.versions.length === 1 && state.files.length === 1);

    // Names that are not in a folder.
    state.reset();
    for (const [id, bad] of [["510.6", "user_a/../user_b/x"], ["510.6", "user_a/./x"], ["510.6", "../user_b/x"], ["510.7", "/x"]]) {
      const result = await use("upload_file", upload("home", bad));
      t.assert("[R38] [" + id + "] the name " + bad + " is refused with no request", result.isError && result.text.startsWith("name must be ") && result.requests.length === 0, seen(result));
    }
    refused("[R38] [510.7] a name with no folder is refused", await use("upload_file", upload("home", "user_a")), "upload");

    // Lists.
    for (const each of ["user_a/1.bin", "user_a/2.txt", "user_ab/3.bin", "user_b/user_a/4.bin", "user_a"]) put("home", each);
    const own = await use("list_files", { bucket: "home" });
    lists("[R38] [510.8] the list has the folder of the user only", own, ["user_a/1.bin", "user_a/2.txt"]);
    t.assert("[R38] [510.8] the count is the number of files in the result", own.json?.count === 2, own.text);
    t.assert("[R38] [510.8] the objects keep their other fields", own.json?.objects?.every((each) => UUID.test(each.versionId) && each.size === 3 && each.versionCount === 1), own.text);
    lists("[R38] [510.8] a filter selects in the folder", await use("list_files", { bucket: "home", filter: "1.bin" }), ["user_a/1.bin"]);
    lists("[R38] [510.8] a filter for another folder gives no file", await use("list_files", { bucket: "home", filter: "user_b" }), []);

    state.reset();
    for (const each of ["user_b/user_a/0.bin", "user_a/1.bin", "user_a/2.bin"]) put("home", each);
    const pages = [];
    const cursors = [];
    for (let cursor, more = true; more && pages.length < 10; ) {
      const page = await use("list_files", { bucket: "home", limit: 1, ...(cursor ? { cursor } : {}) });
      cursors.push([cursor ?? null, new URL(page.requests[0]?.url ?? "/", stub.url).searchParams.get("cursor")]);
      pages.push(...(listedNames(page) ?? ["error: " + page.text]));
      cursor = page.json?.nextCursor;
      more = page.json?.hasMore === true;
    }
    t.assert("[R38] [510.9] each call sends the cursor of the previous page", cursors.length === 3 && cursors.every(([sent, received]) => sent === received), show(cursors));
    t.assert("[R38] [510.9] the pages together have the folder of the user only", same(pages, ["user_a/1.bin", "user_a/2.bin"]), show(pages));

    // The folder of an organization.
    state.reset();
    const team = await use("upload_file", upload("shared", "org_1/a.bin"));
    works("[R38] [510.10] a user uploads to the folder of its organization", team);
    lists("[R38] [510.10] another user of the organization lists the file", await use("list_files", { bucket: "shared" }, userC), ["org_1/a.bin"]);
    downloads("[R38] [510.10] another user of the organization downloads the bytes", await use("download_file", ids(uploaded(team)), userC));

    state.reset();
    const org = put("shared", "org_1/a.bin");
    refused("[R38] [510.11] a user of another organization cannot upload", await use("upload_file", upload("shared", "org_1/x.bin"), userB), "upload");
    lists("[R38] [510.11] a user of another organization lists no file", await use("list_files", { bucket: "shared" }, userB), []);
    refused("[R38] [510.11] a user of another organization cannot download", await use("download_file", ids(org), userB), "download", org);
    refused("[R38] [510.11] a user of another organization cannot delete", await use("delete_file", ids(org), userB), "remove", org);
    t.assert("[R38] [510.11] the file keeps its version", org.versions.length === 1 && state.files.length === 1);

    for (const value of [undefined, 1, "", ".", "..", "org_1/a", "org_1\\a"])
      for (const [tool, operation] of TOOLS)
        refused("[R38] [510.12] the claim value " + (value === undefined ? "absent" : JSON.stringify(value)) + ": " + tool + " is refused", await use(tool, argsFor(tool, org), user("user_x", value)), operation);
    t.assert("[R38] [510.12] the file keeps its version", org.versions.length === 1 && state.files.length === 1);

    // More than one policy for an operation.
    state.reset();
    for (const each of ["user_a/1.bin", "org_1/2.bin", "user_b/3.bin", "org_2/4.bin"]) put("mixed", each);
    lists("[R38] [510.13] the list has the folders of the two policies", await use("list_files", { bucket: "mixed" }), ["user_a/1.bin", "org_1/2.bin"]);
    lists("[R38] [510.13] a filter selects in the two folders", await use("list_files", { bucket: "mixed", filter: "2.bin" }), ["org_1/2.bin"]);
    // hasMore and nextCursor must not tell the user that a file of another folder matches the filter.
    put("mixed", "user_b/3.txt");
    const [match, noMatch] = [
      await use("list_files", { bucket: "mixed", limit: 1, filter: "user_b/3" }),
      await use("list_files", { bucket: "mixed", limit: 1, filter: "user_b/9" }),
    ];
    lists("[R38] [510.13] a filter for a file of another folder gives no file", match, []);
    lists("[R38] [510.13] a filter for an absent file gives no file", noMatch, []);
    t.assert("[R38] [510.13] the two results are the same", match.text === noMatch.text, show([match.text, noMatch.text]));
    const filters = [match, noMatch].flatMap((result) => result.requests.map((r) => new URL(r.url, stub.url).searchParams.get("filter")));
    t.assert("[R38] [510.13] the platform does not receive the filter", same(filters, [null, null]), show(filters));
    lists("[R38] [510.13] one absent claim keeps the folder of the other policy", await use("list_files", { bucket: "mixed" }, user("user_a")), ["user_a/1.bin"]);

    // The tenant.
    state.reset();
    const first = await use("upload_file", upload("invoices", "a.bin"));
    works("[R37] [510.14] upload_file is permitted", first);
    for (const [tool] of TOOLS.slice(1)) works("[R37] [510.14] " + tool + " is permitted", await use(tool, argsFor(tool, uploaded(first))));
    const sent = state.requests.map((r) => ({ url: r.url, claims: access.applicationClaims(r.headers.authorization, service.publicKey) }));
    t.assert("[R37] [510.14] each request is under the tenant default", sent.length === 4 && sent.every(({ url }) => url.startsWith(STORAGE_ROOT + "/tenants/default/")), show(sent));
    t.assert("[R37] [510.14] each application token has the tenant default and the user", sent.every(({ claims }) => claims?.tenantId === "default" && claims.sub === "user_a"), show(sent));
    const noTenant = await use("list_files", { bucket: "invoices" }, user("user_n"));
    t.assert("[R37] [510.14] a user with no tenant claim uses the tenant default", !noTenant.isError && noTenant.requests.length === 1 && noTenant.requests[0].url.startsWith(STORAGE_ROOT + "/tenants/default/"), seen(noTenant));

    // The operator tool, a client with no token and a service caller.
    state.reset();
    const linked = put("locked", "a.bin");
    const without = await names();
    t.assert("[R21] [510.15] create_file_link is absent with no operator token", !without.includes("create_file_link") && without.includes("list_files"), show(without));
    state.operators = { "operator-token": 200 };
    const link = await use("create_file_link", ids(linked), { ...userA, "x-apso-operator-token": "operator-token" });
    t.assert("[R21] [510.15] an operator creates a link in a bucket with no policy", !link.isError && Boolean(link.json?.url), seen(link));
    t.assert("[R21] [510.15] each operator request is under the tenant default", link.requests.length > 1 && link.requests.every((r) => r.url.startsWith(STORAGE_ROOT + "/tenants/default/")), seen(link));

    state.reset();
    const anonymous = await mcpList(server.base + "/mcp");
    t.assert("[R22] [510.16] a request with no token is a 401 and sends no request", anonymous.status === 401 && state.requests.length === 0, String(anonymous.status));
    const internalTools = await names(key(KEY), "/mcp/internal");
    t.assert("[R29] [510.17] /mcp/internal has no storage tool", internalTools.includes("list_documents") && !internalTools.some((tool) => tool.endsWith("_file") || tool === "list_files" || tool === "create_file_link"), show(internalTools));
    const internal = await use("list_files", { bucket: "invoices" }, key(KEY), "/mcp/internal");
    t.assert("[R29] [510.17] list_files on /mcp/internal fails and sends no request", internal.isError && internal.requests.length === 0, seen(internal));

    // Answers of the platform that the service cannot check.
    state.reset();
    const kept = put("home", "user_a/a.bin");
    const answerWith = (status, body) => (_req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      return res.end(JSON.stringify(body));
    };
    for (const [label, status, body, text] of [
      ["a lookup with status 404", 404, { statusCode: 404 }, "Storage returned HTTP 404."],
      ["a lookup with no name", 200, { object: { id: kept.id } }, "Storage request failed."],
      ["a lookup with a name that is not text", 200, { object: { id: kept.id, name: null } }, "Storage request failed."],
      ["a lookup with no object", 200, {}, "Storage request failed."],
    ])
      for (const tool of ["download_file", "delete_file"]) {
        state.fail = answerWith(status, body);
        const result = await use(tool, ids(kept));
        t.assert("[R38] [510.21] " + label + " stops " + tool, result.isError && result.text === text && result.requests.length === 1 && result.requests[0].method === "GET" && result.requests[0].url.endsWith("/objects/" + kept.id), seen(result));
      }
    state.fail = undefined;
    t.assert("[R38] [510.21] the file keeps its version", kept.versions.length === 1);

    const hidden = { id: "hidden-object", versionId: V1 };
    for (const [label, body] of [
      ["no objects array", { count: 1, hasMore: false, hidden }],
      ["objects that is null", { objects: null, hidden }],
      ["an object with no name", { objects: [{ id: kept.id, name: kept.name }, hidden], count: 2, hasMore: false, nextCursor: null }],
    ]) {
      state.fail = answerWith(200, body);
      const result = await use("list_files", { bucket: "home" });
      t.assert("[R38] [510.22] a list with " + label + " is an error with no file", result.isError && result.text === "Storage request failed.", seen(result));
    }
    state.fail = undefined;

    // A folder policy and a policy for any signed-in user.
    state.reset();
    put("open", "user_a/1.bin");
    const other = put("open", "user_b/2.bin");
    lists("[R37] [510.23] the list has the files of each folder", await use("list_files", { bucket: "open" }), ["user_a/1.bin", "user_b/2.bin"]);
    const free = await use("download_file", ids(other));
    t.assert("[R37] [510.23] a download in another folder sends no lookup", !free.isError && free.requests.length === 1 && free.requests[0].url.endsWith("/download"), seen(free));

    // apso test access finds the same rules, and finds a policy check that permits each call.
    psql("postgres", `create database ${accessDb}`);
    const proof = accessCommand(project, accessDb);
    t.assert("[R36,R37,R38] [510.19] apso test access exits 0", proof.status === 0, proof.shown);
    for (const rule of ["R36", "R37", "R38"]) t.assert(`[${rule}] [510.19] apso test access gives ${rule} the result pass`, proof.outcome(rule) === "pass", proof.shown);
    const storageGo = path.join(project, "autogen/routes/storage.go");
    const source = fs.readFileSync(storageGo, "utf8");
    const permissive = source.replace(/(func storageAccessFor\([^\n]*\{\n)/, "$1\tif true {\n\t\treturn storageAccess{all: true}, nil\n\t}\n");
    try {
      fs.writeFileSync(storageGo, permissive);
      const broken = accessCommand(project, accessDb);
      t.assert("[R36,R38] [510.19] apso test access exits 1 when each call is permitted", permissive !== source && broken.status === 1, broken.shown);
      for (const rule of ["R36", "R38"]) t.assert(`[${rule}] [510.19] apso test access gives ${rule} the result FAIL when each call is permitted`, broken.outcome(rule) === "FAIL", broken.shown);
    } finally {
      fs.writeFileSync(storageGo, source);
    }
  } finally {
    stub.close();
    psql("postgres", `drop database if exists ${accessDb} with (force)`);
  }
  return t.failures;
}

if (language === "go") {
  cases["postgrest-only"] = { ...cases.jwt, run: goPostgrestOnly };
  cases["scoped-extensions"] = { ...cases.jwt, run: goScopedExtensions };
  cases["storage-policies"] = { ...cases.jwt, schema: storageSchema(scopedDocument("organizationId", { mcp: true }), { buckets: POLICY_BUCKETS }), run: goStoragePolicies };
  cases["storage-mcp"] = { ...cases.jwt, schema: storageSchema(scopedDocument("organizationId")), run: goStorageMcp };
  const graphql = (schema) => ({ ...schema, apiType: "Graphql" });
  cases["graphql-jwt"] = {
    ...cases.jwt,
    schema: graphql({ entities: entities(cases.jwt.auth), relationships: relationships(cases.jwt.auth) }),
    run: goGraphqlCase,
  };
  cases["graphql-better-auth"] = { auth: BETTER_AUTH, schema: graphql(SESSION_AUTH.schema), run: graphqlAuthEntitiesCase };
  cases["graphql-no-auth"] = { schema: graphql({ entities: entities(), relationships: relationships() }), run: graphqlNoAuthCase };
  cases["graphql-no-entity"] = { schema: graphql({ http: false, entities: entities(), relationships: relationships() }), run: graphqlNoEntityCase };
}

// ---------- storage tools over the life of a service (apsoai/cli#485) ----------
// Two projects: an existing service that adds a bucket, and a service that has
// one from its first generate. The scenarios are in features/485.feature.

const STORAGE_FIXTURE = new URL("../test/apsorc-json/storage-valid.json", import.meta.url);
const STORAGE_TOOLS = ["delete_file", "download_file", "list_files", "upload_file"];
const INVOICE_TOOLS = ["create_invoice", "delete_invoice", "get_invoice", "list_invoices", "update_invoice"];
/** The folders of a project that apso generate writes in. */
const GENERATED_FOLDERS = { typescript: ["src"], python: ["app"], go: ["autogen", "cmd"] }[language];

/** Each signed-in user can use the four file tools. */
const ALL_SIGNED_IN = [signedIn(...STORAGE_OPERATIONS)];

/** The .apsorc content of the storage fixture, with or without its storage block. */
function lifecycleSchema(withStorage, policies = ALL_SIGNED_IN) {
  const { entities: [invoice], relationships: links, storage } = JSON.parse(fs.readFileSync(STORAGE_FIXTURE, "utf8"));
  const scoped = { ...invoice, mcp: true, scopeBy: "organizationId", fields: [...invoice.fields, { name: "organizationId", type: "text" }] };
  const buckets = storage.buckets.map((bucket) => ({ ...bucket, policies }));
  return { language, entities: [scoped], relationships: links, storage: withStorage ? { buckets } : undefined };
}

/**
 * How a language differs: the arguments of its file tools and the result field
 * with the file content. `file` is a file of the stub.
 */
function storageAdapter() {
  const mimeType = "application/octet-stream";
  // The tools of the Python and Go templates.
  const byId = {
    upload: (name, bytes) => ({ bucket: "invoices", name, mimeType, contentBase64: bytes.toString("base64"), attemptId: crypto.randomUUID() }),
    list: { bucket: "invoices" },
    download: (file) => ({ bucket: "invoices", objectId: file.id, versionId: file.versions.at(-1).id }),
    content: "contentBase64",
    remove: (file, versionId) => ({ bucket: "invoices", objectId: file.id, versionId }),
  };
  // The tools of @apso/mcp.
  const byName = {
    upload: (name, bytes) => ({ name, content: bytes.toString("base64"), contentType: mimeType }),
    list: {},
    download: (file) => ({ name: file.name }),
    content: "content",
    remove: (file, version) => ({ name: file.name, version }),
  };
  return language === "typescript" ? byName : byId;
}

const isRunning = (server) => Boolean(server?.child) && server.child.exitCode === null && server.child.signalCode === null;

/** Stop a service and wait until its process has ended. */
async function stop(server) {
  if (!isRunning(server)) return;
  const { child } = server;
  const ended = new Promise((resolve) => child.once("exit", resolve));
  child.kill();
  const force = setTimeout(() => child.kill("SIGKILL"), 5000);
  await ended;
  clearTimeout(force);
}

async function storageLifecycle(name, p, boot, project) {
  const t = checker(name);
  const adapter = storageAdapter();
  const stub = await access.startStorageStub("invoices");
  const env = { APSO_API_KEY: KEY, ...stub.env };
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "apso-storage-new-"));
  const newDb = `auth_smoke_${language}_storage_new_${process.pid}`;
  let server;

  // TypeScript, Python and Go use one storage tenant for each user.
  const storageTenant = "default";
  const permissions = ["upload", "write", "list", "download", "remove"].map((grant) => `storage:${grant}`);
  const user = (tenant) => ({ authorization: `Bearer ${mint({ ...p.claims(tenant), permissions })}` });
  const withClient = async (tenant, run) => {
    const client = await mcpClient(`${server.base}/mcp`, user(tenant));
    try {
      return await run(client);
    } finally {
      await client.close();
    }
  };
  const toolNames = (tenant) => withClient(tenant, async (client) => (await client.listTools()).tools.map((tool) => tool.name).sort());
  /** One tool call: whether it is an error, its text and its JSON. */
  const use = (tenant, tool, args) =>
    withClient(tenant, async (client) => {
      const result = await client.callTool({ name: tool, arguments: args });
      const text = result.content?.[0]?.text ?? "";
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { isError: result.isError === true, text, json };
    });
  const upload = async (bytes) => {
    const result = await use("org_a", "upload_file", adapter.upload("a.bin", Buffer.from(bytes)));
    if (result.isError) throw new Error(`upload_file failed: ${result.text}`);
    return result;
  };
  const stored = () => stub.file(storageTenant, "a.bin");
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const hasBytes = (version, bytes) => version !== undefined && version.bytes.equals(Buffer.from(bytes));
  const hasStorageTools = (names) => STORAGE_TOOLS.every((tool) => names.includes(tool));
  const downloads = (label, result, bytes) =>
    t.assert(label, !result.isError && result.json?.[adapter.content] === Buffer.from(bytes).toString("base64"), result.text);

  const complete = (id) => t.assert(`[R21] [${id}] complete`, true);
  /** Run the checks of one scenario. A throw fails that scenario only. */
  const scenario = async (id, run) => {
    try {
      await run();
    } catch (error) {
      t.assert(`[R21] [${id}] the checks stopped`, false, error.message);
    }
  };
  /** Start a service. When it does not start, each scenario that uses it fails. */
  const startWith = async (run) => {
    try {
      server = await run();
    } catch (error) {
      server = {
        get base() {
          throw error;
        },
      };
    }
  };

  const withoutStorage = async () => {
    const files = GENERATED_FOLDERS.flatMap((dir) => fs.readdirSync(path.join(project, dir), { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));
    const named = files.filter((file) => STORAGE_TOOLS.some((tool) => fs.readFileSync(file, "utf8").includes(tool)));
    t.assert("[R21] [485.7] no generated file has a storage tool", files.length > 0 && named.length === 0, named.join(", "));
    const names = await toolNames("org_a");
    t.assert("[R21] [485.7] /mcp has the Invoice tools only", same(names, INVOICE_TOOLS), names.join(", "));
    const listed = await use("org_a", "list_invoices", {});
    t.assert("[R23] [485.7] a user can call list_invoices", !listed.isError, listed.text);
    t.assert("[R21] [485.7] the storage API gets no request", stub.requests.length === 0, JSON.stringify(stub.requests));
    complete("485.7");
  };

  // apsoai/cli#505: the settings of the preceding leg must not reach this service.
  const entityTools = async () => {
    const names = await toolNames("org_a");
    t.assert("[R21] [505.1] /mcp has the Invoice tools only", same(names, INVOICE_TOOLS), names.join(", "));
    const listed = await use("org_a", "list_invoices", {});
    t.assert("[R23] [505.1] list_invoices gives an empty list", !listed.isError && same(rows(listed.json), []), listed.text);
    complete("505.1");
  };

  const ownSettings = async () => {
    const rc = JSON.parse(fs.readFileSync(path.join(project, ".apsorc")));
    const rootFolder = { typescript: "src", python: "app", go: "." }[language];
    // A leaked "http": false removes the REST route that the tool calls.
    t.assert("[R23] [505.2] the .apsorc has no http key", !("http" in rc), JSON.stringify(rc.http));
    t.assert("[R23] [505.2] the .apsorc has the apiType rest", rc.apiType === "rest", rc.apiType);
    t.assert(`[R23] [505.2] the .apsorc has the rootFolder ${rootFolder}`, rc.rootFolder === rootFolder, rc.rootFolder);
    complete("505.2");
  };

  const withoutToken = async () => {
    const anonymous = await mcpList(`${server.base}/mcp`);
    t.assert("[R22] [505.3] /mcp with no credential is a 401", anonymous.status === 401, String(anonymous.status));
    const invalid = await mcpList(`${server.base}/mcp`, { authorization: "Bearer not-a-token" });
    t.assert("[R22] [505.3] /mcp with a token that is not valid is a 401", invalid.status === 401, String(invalid.status));
    complete("505.3");
  };

  const addedStorage = async () => {
    const before = await toolNames("org_a");
    t.assert("[R21] [485.3] the service has no storage tool before", !before.some((tool) => STORAGE_TOOLS.includes(tool)), before.join(", "));
    await stop(server);
    generate(project, p.auth, lifecycleSchema(true));
    server = await boot(env);
    stub.reset();
    const names = await toolNames("org_a");
    t.assert("[R21] [485.3] /mcp has the storage tools", hasStorageTools(names), names.join(", "));
    t.assert("[R21] [485.3] /mcp keeps list_invoices", names.includes("list_invoices"), names.join(", "));
    await upload([0, 255, 16, 128]);
    t.assert(`[R6] [485.3] the storage API has the bytes for ${storageTenant}`, hasBytes(stored()?.versions[0], [0, 255, 16, 128]));
    complete("485.3");
  };

  const entityToolWithStorage = async () => {
    const names = await toolNames("org_a");
    t.assert("[R21] [505.4] the service has the storage tools", hasStorageTools(names), names.join(", "));
    const listed = await use("org_a", "list_invoices", {});
    t.assert("[R23] [505.4] list_invoices gives an empty list", !listed.isError && same(rows(listed.json), []), listed.text);
    complete("505.4");
  };

  const newService = async () => {
    const names = await toolNames("org_a");
    t.assert("[R21] [485.1] /mcp has the storage tools", hasStorageTools(names), names.join(", "));
    await upload([0, 255, 16, 128]);
    t.assert(`[R6] [485.1] the storage API has the bytes for ${storageTenant}`, hasBytes(stored()?.versions[0], [0, 255, 16, 128]));
    const listed = await use("org_a", "list_files", adapter.list);
    t.assert("[R6] [485.1] list_files has a.bin", !listed.isError && listed.json?.objects?.some((file) => file.name === "a.bin") === true, listed.text);
    complete("485.1");
  };

  const regenerated = async (restart) => {
    await upload([0, 255, 16, 128]);
    const { pid } = server.child;
    await stop(server);
    generate(restart.project, p.auth, lifecycleSchema(true));
    server = await restart.start();
    t.assert("[R21] [485.2] a new process serves the regenerated project", server.child.pid !== pid, `pid ${pid}`);
    const names = await toolNames("org_a");
    t.assert("[R21] [485.2] /mcp has the storage tools", hasStorageTools(names), names.join(", "));
    downloads("[R6] [485.2] download_file gives the same bytes", await use("org_a", "download_file", adapter.download(stored())), [0, 255, 16, 128]);
    complete("485.2");
  };

  const withoutGrant = async () => {
    await upload([1, 2, 3]);
    const file = stored();
    const [{ id: versionId }] = file.versions;
    stub.grants.delete("remove");
    const removal = await use("org_a", "delete_file", adapter.remove(file, versionId));
    t.assert("[R11] [485.5] delete_file without the remove grant is a 403", removal.isError && removal.text.includes("403"), removal.text);
    t.assert("[R11] [485.5] a.bin keeps its version", same(stored()?.versions.map((v) => v.id), [versionId]));
    const download = await use("org_a", "download_file", adapter.download(file));
    t.assert("[R11] [485.5] download_file still works", !download.isError, download.text);
    complete("485.5");
  };

  const oneVersion = async () => {
    await upload([1]);
    await upload([2]);
    const file = stored();
    const [first, second] = file.versions.map((v) => v.id);
    if (!second) throw new Error("The second upload did not add a version");
    const removal = await use("org_a", "delete_file", adapter.remove(file, first));
    t.assert("[R6] [485.6] delete_file with the first version is not an error", !removal.isError, removal.text);
    t.assert("[R6] [485.6] the second version remains", same(stored()?.versions.map((v) => v.id), [second]));
    downloads("[R6] [485.6] download_file gives the second version", await use("org_a", "download_file", adapter.download(stored())), [2]);
    complete("485.6");
  };

  try {
    // An existing service, first with no storage.
    await startWith(() => boot(env));
    await scenario("485.7", withoutStorage);
    await scenario("505.1", entityTools);
    await scenario("505.2", ownSettings);
    await scenario("505.3", withoutToken);
    await scenario("485.3", addedStorage);
    await scenario("505.4", entityToolWithStorage);
    await stop(server);

    // A service that has storage from its first generate.
    stub.reset();
    let created;
    const startCreated = () => start(created, newDb, env);
    await startWith(() => {
      created = scaffold(folder);
      removeApsoEnv(created);
      psql("postgres", `create database ${newDb}`);
      generate(created, p.auth, lifecycleSchema(true), true);
      return startCreated();
    });
    await scenario("485.1", newService);
    stub.reset();
    await scenario("485.2", () => regenerated({ project: created, start: startCreated }));
    // When [485.2] stopped before its restart, the next scenarios still need a service.
    if (!isRunning(server)) await startWith(startCreated);
    // Storage policies separate the users in all three languages: refer to the leg storage-policies.
    for (const [id, run] of [["485.5", withoutGrant], ["485.6", oneVersion]]) {
      stub.reset();
      await scenario(id, run);
    }
  } finally {
    if (t.failures.length > 0 && server.log) console.log(server.log().slice(-2000));
    await stop(server);
    stub.close();
    fs.rmSync(folder, { recursive: true, force: true });
    psql("postgres", `drop database if exists ${newDb} with (force)`);
  }
  return t.failures;
}

cases["storage-lifecycle"] = {
  ...cases.jwt,
  schema: lifecycleSchema(false),
  run: storageLifecycle,
};

// ---------- storage policies (apsoai/cli#511) ----------
// The first generate has each bucket of features/511.feature, so the leg does
// not generate again: a second generate would undo a mutation.

const PYTHON_STORAGE = JSON.parse(fs.readFileSync(new URL("../test/fixtures/storage-policies.json", import.meta.url), "utf8"));

/** Run a CLI command in the project; it does not block, so the servers of this script can answer. */
const runCli = (args, cwd, env) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });

async function pythonStoragePolicies(name, p, boot, project) {
  const t = checker(name);
  const provider = authTypes.resolveJwtAuth(p.auth);
  const issuer = await access.startIssuer(provider);
  const stub = await access.startStorageStub(PYTHON_STORAGE.buckets.map((bucket) => bucket.name), ["default"]);
  // Stands for the real platform: the command must not send it a request.
  const platform = { requests: 0 };
  const other = http.createServer((_req, res) => {
    platform.requests += 1;
    res.writeHead(500).end();
  });
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve));
  const envFile = path.join(project, ".env");
  const envBefore = fs.readFileSync(envFile, "utf8");
  try {
    const server = await boot({ APSO_API_KEY: KEY, ...stub.env, ...issuer.env });
    await access.runStorageCases({
      t,
      buckets: PYTHON_STORAGE.buckets,
      stub,
      user: issuer.user,
      mcp: (headers) => access.connectMcp(server.base, headers),
      userIdClaim: provider.claims.userId,
      note: (line) => console.log(`  ${line}`),
    });

    const config = { ...JSON.parse(stub.env.APSO_STORAGE_CONFIG), apiUrl: `http://127.0.0.1:${other.address().port}` };
    fs.writeFileSync(envFile, `${envBefore.trimEnd()}\nAPSO_STORAGE_CONFIG='${JSON.stringify(config)}'\nAPSO_STORAGE_SIGNING_KEY=other\n`);
    const db = `auth_smoke_python_storage_policies_access_${process.pid}`;
    psql("postgres", `create database ${db}`);
    try {
      const own = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("APSO_") || k === "APSO_INTERNAL"));
      const run = await runCli(["test", "access", "--json"], project, {
        ...own,
        DATABASE_URL: `${PG.replace(/^postgres(ql)?:/, "postgresql+asyncpg:")}/${db}`,
        DATABASE_SYNC: "true",
      });
      const shown = `exit ${run.code}\n${run.stdout.slice(-3000)}\n${run.stderr.slice(-1000)}`;
      const result = JSON.parse(run.stdout.trim().split("\n").at(-1) || "{}");
      t.assert("[R21] [511.19] apso test access exits with code 0", run.code === 0, shown);
      const passed = (id) => result.lines?.some((line) => line.id === id && line.result === "pass" && line.cases > 0) === true;
      const enforced = (id) => access.RULES.find((rule) => rule.id === id).status.python === "enforced";
      t.assert("[R36] [511.19] apso test access passes R36, which is enforced", passed("R36") && enforced("R36"), shown);
      t.assert("[R37] [511.19] apso test access passes R37, which is enforced", passed("R37") && enforced("R37"), shown);
      t.assert("[R38] [511.19] apso test access passes R38, which is enforced", passed("R38") && enforced("R38"), shown);
      t.assert("[R21] [511.19] apso test access sends no request to the storage API of the project .env", platform.requests === 0, String(platform.requests));
      t.assert("[R21] [511.19] complete", true);
    } finally {
      psql("postgres", `drop database if exists ${db} with (force)`);
    }
  } finally {
    fs.writeFileSync(envFile, envBefore);
    other.close();
    stub.close();
    issuer.close();
  }
  return t.failures;
}

// ---------- storage policies (apsoai/cli#512) ----------
// No policy names "remove". The cases of src/lib/access/cases.ts follow from this list.

const ORGANIZATION_CLAIM = "app_metadata.org_id";
const STORAGE_POLICIES = [
  { operations: ["download"], condition: { type: "signed-in" } },
  { operations: ["upload", "list"], condition: { type: "folder", claim: "sub" } },
  { operations: ["upload"], condition: { type: "folder", claim: ORGANIZATION_CLAIM } },
];

async function storagePolicies(name, p, boot) {
  const t = checker(name);
  const stub = await access.startStorageStub("invoices");
  try {
    const { base } = await boot({ APSO_API_KEY: KEY, ...stub.env });
    const user = ({ tenant, claims = {} } = {}) => {
      const payload = p.claims(tenant);
      for (const [claim, value] of Object.entries(claims)) access.setClaim(payload, claim, value);
      return { authorization: `Bearer ${mint(payload)}` };
    };
    const { entities: parsed, relationshipMap } = parser.parseApsorcV2({ version: 2, rootFolder: "src", ...p.schema });
    await access.runAccessCases({
      base,
      model: access.buildModel(parsed, relationshipMap, language, p.auth),
      t,
      key: key(KEY),
      user,
      mcp: (headers) => access.connectMcp(base, headers),
      storage: { policies: STORAGE_POLICIES, stub },
      log: console.log,
      warn: (line) => warnings.add(line),
    });

    // Two users of one organization share its folder.
    stub.reset();
    const file = "org_1/report.bin";
    const upload = async (sub, tenant) => {
      const client = await access.connectMcp(base, user({ tenant, claims: { sub } }));
      return client.callTool("upload_file", { name: file, content: Buffer.from(sub).toString("base64") });
    };
    const versions = () => stub.file("default", file)?.versions.map((version) => version.bytes.toString()) ?? [];
    for (const sub of ["user_a", "user_b"]) {
      const { error } = await upload(sub, "org_1");
      t.assert(`[R38] ${sub} of org_1 can upload to the folder of org_1`, error === undefined && versions().at(-1) === sub, error);
    }
    const sent = stub.requests.length;
    const { error = "permitted" } = await upload("user_c", "org_2");
    t.assert("[R38] user_c of org_2 cannot upload to the folder of org_1", error.includes('"status":403') && stub.requests.length === sent, error);
    t.assert("[R38] the file of org_1 has only the versions of its users", JSON.stringify(versions()) === JSON.stringify(["user_a", "user_b"]), versions().join(", "));
  } finally {
    stub.close();
  }
  return t.failures;
}

if (language === "typescript")
  cases["storage-policies"] = { ...cases.jwt, schema: lifecycleSchema(true, STORAGE_POLICIES), run: storagePolicies };
if (language === "python")
  cases["storage-policies"] = {
    ...cases.jwt,
    schema: { entities: [DOCUMENT], relationships: [], storage: PYTHON_STORAGE },
    run: pythonStoragePolicies,
  };

// AUTH_SMOKE_PROJECT: a directory to scaffold into once and reuse, so the
// break-each-rule job does not install dependencies for every run.
const reuse = process.env.AUTH_SMOKE_PROJECT;
const work = reuse || fs.mkdtempSync(path.join(os.tmpdir(), "apso-auth-smoke-"));
const failures = [];
try {
  const fresh = !fs.existsSync(path.join(work, "authapp"));
  if (fresh) console.log(`==> Scaffolding a ${language} project in ${work}`);
  if (reuse) fs.mkdirSync(work, { recursive: true });
  const project = fresh ? scaffold(work) : path.join(work, "authapp");
  if (fresh) {
    // A new project gets a development key in .env, which git ignores. The
    // cases below set the service's key source themselves, so take it out
    // (the TypeScript service reads .env).
    const t = checker("init");
    const env = fs.readFileSync(path.join(project, ".env"), "utf8");
    t.assert("[R14] apso init writes a development key and the local flag to .env", /^APSO_API_KEY=apso_dev_\w{32,}$/m.test(env) && /^APSO_LOCAL=1$/m.test(env));
    t.assert("[R14] .env is git-ignored in the scaffold", spawnSync("git", ["check-ignore", "-q", ".env"], { cwd: project }).status === 0);
    removeApsoEnv(project);
    failures.push(...t.failures);
  }
  if (only.length === 0 || only.includes("generate")) {
    console.log(`==> ${language} / generate`);
    failures.push(...(await serveToolMarker(project)), ...buildTimeCases(project, fresh));
  }
  for (const [name, p] of Object.entries(cases)) {
    if (only.length > 0 && !only.includes(name)) continue;
    console.log(`==> ${language} / ${name}`);
    // The process id keeps two runs on one Postgres server off each other's databases.
    const db = `auth_smoke_${language}_${name.replace(/\W/g, "_")}_${process.pid}`;
    let server;
    let restore;
    // (Re)start the service on an empty database with these APSO_* settings.
    const boot = async (env = {}) => {
      if (server) {
        server.child.kill();
        await sleep(300);
      }
      psql("postgres", `drop database if exists ${db} with (force)`);
      psql("postgres", `create database ${db}`);
      server = await start(project, db, env);
      return server;
    };
    try {
      generate(project, p.auth, p.schema, fresh);
      restore = mutate(project, language);
      // generate() compiled the service before the removal, so compile it again.
      if (process.env.AUTH_SMOKE_MUTATION) compileService(project);
      {
        // The marker the hosted platform reads from the pushed source.
        const t = checker(name);
        const manifest = JSON.parse(fs.readFileSync(path.join(project, ".apso", "manifest.json"), "utf8"));
        t.assert("[R20] apso generate writes the access marker", manifest.accessContract === 1 && /^\d+\.\d+\.\d+/.test(manifest.cliVersion), JSON.stringify(manifest));
        t.assert("[R20] the access marker is not git-ignored", spawnSync("git", ["check-ignore", "-q", ".apso/manifest.json"], { cwd: project }).status === 1);
        failures.push(...t.failures);
      }
      const f = p.run ? await p.run(name, p, boot, project) : p.auth ? await jwtCase(name, p, boot, project) : await keyCase(name, boot, project, db);
      if (f.length > 0) console.log(server?.log().slice(-2000));
      failures.push(...f);
    } catch (e) {
      console.log(`  FAIL ${e.message}`);
      failures.push(`${name}: ${e.message.slice(0, 2000)}`);
    } finally {
      server?.child.kill();
      try {
        await sleep(300);
        psql("postgres", `drop database if exists ${db} with (force)`);
      } catch {
        // best effort
      } finally {
        restore?.();
      }
    }
  }
} finally {
  jwks.close();
  betterAuthServer?.kill();
  if (!process.env.AUTH_SMOKE_KEEP && !reuse) fs.rmSync(work, { recursive: true, force: true });
}

// The per-rule result. A case that names no rule or an unknown one, and (on a
// full run) a rule marked enforced or refused for this language with no case,
// fail the run: the rule list and the suite cannot drift apart.
if (warnings.size > 0) console.log(`\nWarnings (not rule failures):\n${[...warnings].map((w) => `- ${w}`).join("\n")}`);
console.log(`\n${report.table()}`);
// R19 (browser preflight refusal for x-api-key) is enforced by the platform gateway and proven in deployed mode (apso test access --url).
const drift = [...report.problems(), ...(only.length === 0 ? report.uncovered((rule) => rule.id !== "R19").map((id) => `${id} is marked ${access.RULES.find((r) => r.id === id).status[language]} for ${language} in src/lib/access/rules.json but no case ran for it`) : [])];
for (const d of drift) failures.push(`rules: ${d}`);
if (process.env.AUTH_SMOKE_RESULTS)
  fs.writeFileSync(process.env.AUTH_SMOKE_RESULTS, JSON.stringify({ language, rows: report.rows(), results: report.results, failures }, null, 2));

if (failures.length > 0) {
  console.log(`\nFAIL (${language}): ${failures.length} check(s) failed`);
  for (const f of failures) console.log(`- ${f}`);
  process.exit(1);
}
console.log(`\nPASS (${language}): every auth check passed`);
