/**
 * Break each access rule on purpose (apsoai/cli#210).
 *
 * Each entry removes one protection from the service the auth smoke generates,
 * by editing the generated guard, controller or service in the temp project.
 * scripts/break-each-rule.mjs applies them one at a time and requires the
 * suite to fail a case for every rule the entry names. Nothing here ships: the
 * edits exist only in the test project, and there is no switch in a generated
 * service that turns a protection off.
 *
 * An edit is [file, find, replace]. `*` in the file matches one path segment.
 * An entry with no edits for a language does not run for it.
 */
import fs from "node:fs";
import path from "node:path";

const TS = {
  key: "src/autogen/guards/key.guard.ts",
  auth: "src/autogen/guards/auth.guard.ts",
  scope: "src/autogen/guards/scope.guard.ts",
  permission: "src/autogen/guards/permission.guard.ts",
  relations: "src/autogen/guards/relations.interceptor.ts",
  storage: "src/autogen/guards/storage.ts",
  controllers: "src/autogen/*/*.controller.ts",
  services: "src/autogen/*/*.service.ts",
};
const PY = { auth: "app/autogen/auth.py", permission: "app/autogen/permissions.py", services: "app/autogen/services/*.py", storage: "app/autogen/storage.py" };
const GO = { auth: "autogen/middleware/auth.go", permission: "autogen/middleware/permission.go", services: "autogen/services/*.go", storage: "autogen/routes/storage.go" };

export const MUTATIONS = [
  {
    id: "default-deny",
    removes: "the refusal when no key source and no sign-in is configured",
    rules: ["R0"],
    legs: ["no-auth"],
    typescript: [[TS.key, /this\.refuse\(request, NO_SOURCE,/, "return true; this.refuse(request, NO_SOURCE,"]],
    python: [[PY.auth, /_refuse\(request, NO_CREDENTIAL if _KEYS or _SERVICE_JWKS else NO_SOURCE\)/, "pass"]],
    go: [[GO.auth, /refuse\(c, noSource\)/, "c.Next()"]],
  },
  {
    id: "credential-required",
    removes: "the refusal of a request with no credential",
    rules: ["R1"],
    legs: ["jwt"],
    typescript: [[TS.key, /await this\.authGuard\.canActivate\(context\);/, "if (!request.headers.authorization) return true; await this.authGuard.canActivate(context);"]],
    python: [[PY.auth, /ctx = await _require_user\(request\)/, 'ctx = await _require_user(request) if request.headers.get("authorization") else AuthContext()']],
    go: [[GO.auth, /\n\t\tuserAuth\(c, false\)\n/, '\n\t\tif c.GetHeader("Authorization") == "" {\n\t\t\tsetAuth(c, &AuthContext{Roles: []string{}})\n\t\t\tc.Next()\n\t\t\treturn\n\t\t}\n\t\tuserAuth(c, false)\n']],
  },
  {
    id: "audience-check",
    removes: "the token audience check",
    rules: ["R2"],
    legs: ["jwt"],
    typescript: [[TS.auth, /audience: provider\.provider !== "cognito" && audiences\.length > 0 \? audiences : undefined,/, ""]],
    python: [[PY.auth, /"verify_aud": bool\(AUDIENCE\) and not cognito/, '"verify_aud": False']],
    go: [
      // Without MCP tools the parser checks the audience; with them the check accepts the MCP URL too.
      [GO.auth, /if p\.audience != "" && !cognito && mcpResource == "" \{/, 'if false && !cognito && mcpResource == "" {'],
      [GO.auth, /if p\.audience != "" && !cognito && mcpResource != "" \{/, 'if false && !cognito && mcpResource != "" {'],
    ],
  },
  {
    id: "issuer-check",
    removes: "the refusal of a token whose issuer is not listed (it is checked against a listed provider's keys instead)",
    rules: ["R2", "R3"],
    legs: ["jwt"],
    typescript: [[TS.auth, /provider = BY_ISSUER\.get\(iss\);/, "provider = BY_ISSUER.get(iss) ?? PROVIDERS[0];"]],
    python: [[PY.auth, /(p = PROVIDERS\.get\(iss\) if isinstance\(iss, str\) else None)\n/, "$1\n    p = p or _PROVIDERS[0]\n"]],
    go: [[GO.auth, /p, ok := providers\[iss\]\n/, "p, ok := providers[iss]\n\tif !ok {\n\t\tfor _, listed := range providers {\n\t\t\tp, ok = listed, true\n\t\t}\n\t}\n"]],
  },
  {
    id: "mcp-audience-any-token",
    removes: "the rule that only a Better Auth access token may be one issued for the MCP URL",
    rules: ["R2"],
    legs: ["better-auth"],
    typescript: [[TS.auth, /if \(provider\.provider === "better-auth" && !accessToken\) audiences = \[provider\.audience\];/, ""]],
    python: [[PY.auth, /(get_unverified_header\(token\)\.get\("typ"\) != "at\+jwt":\n\s+)audiences = \[AUDIENCE\]/, "$1pass"]],
    go: [[GO.auth, /\(p\.name != "better-auth" \|\| token\.Header\["typ"\] == "at\+jwt"\)/, "true"]],
  },
  {
    id: "auth-entity-routes",
    removes: "the refusal of a signed-in user on an auth entity's routes",
    rules: ["R28"],
    legs: ["auth-entities"],
    typescript: [[TS.key, /if \(route && AUTH_ENTITY_ROUTES\.has\(route\.toLowerCase\(\)\)\) \{/, "if (false) {"]],
    python: [[PY.auth, /in AUTH_ENTITY_ROUTES:/, "in set():"]],
    // serviceOnlyRoute decides for REST (AuthMiddleware) and GraphQL (Authorize).
    go: [[GO.auth, /return authEntityRoutes\[strings\.ToLower\(route\)]/, "return false"]],
  },
  {
    id: "key-compare",
    removes: "the API key comparison",
    rules: ["R5"],
    legs: ["no-auth"],
    typescript: [[TS.key, /if \(!match\) this\.refuse\(request, WRONG_KEY, "api key not recognised"\);\s*serviceId = match\./, "serviceId = (match ?? digest)."]],
    python: [[PY.auth, /if not matches:\n\s+_refuse\(request, WRONG_KEY\)\n\s+key_id = matches\[0\]/, "key_id = (matches or [digest])[0]"]],
    go: [[GO.auth, /refuse\(c, wrongKey\)\n\s+return nil, true/, 'id = "any"']],
  },
  {
    id: "tenant-filter",
    removes: "the tenant filter on reads",
    rules: ["R6", "R7"],
    legs: ["jwt"],
    typescript: [
      [TS.controllers, /filter: \(req: any\) =>\s*(skipScope\(req\)\s*\?\s*\{\}\s*:)?/g, "filter: (req: any) => true ? {} :"],
      [TS.scope, /const hasAccess = await this\.verifyResourceAccess\(/, "const hasAccess = true || await this.verifyResourceAccess("],
    ],
    python: [[PY.services, /, scope=scope\)/g, ")"]],
    go: [[GO.services, /q = q\.Where\(`CAST\("`\+table\+`"\."`\+col\+`" AS TEXT\) = \?`, v\)/g, "_, _ = table, col"]],
  },
  {
    id: "write-scope",
    removes: "the tenant limit on update and delete by id, leaving it on reads only",
    rules: ["R6"],
    legs: ["jwt"],
    typescript: [
      [TS.controllers, /filter: \(req: any\) =>\s*(skipScope\(req\)\s*\?\s*\{\}\s*:)?/g, 'filter: (req: any) => req.method !== "GET" ? {} :'],
      [TS.scope, /\(operation === "get" \|\| operation === "update" \|\| operation === "delete"\) &&/, '(operation === "get") &&'],
    ],
    python: [[PY.services, /(def _scope_values\(self, op: str\) -> dict:\n(?:.*\n)*?)(        a = self\.auth\n)/g, '$1        if op in ("update", "delete"):\n            return {}\n$2']],
    go: [[GO.services, /\t_ = op\n/g, '\tif op == "update" || op == "delete" {\n\t\treturn q, nil, nil\n\t}\n']],
  },
  {
    id: "tenant-filter-not-forced",
    removes: "the forced tenant condition, leaving the tenant as a query filter a caller can add to",
    rules: ["R7"],
    legs: ["jwt"],
    typescript: [[TS.controllers, /filter: \(req: any\) =>\s*(skipScope\(req\)\s*\?\s*\{\}\s*:)?/g, "filter: (req: any) => true ? {} :"]],
  },
  {
    id: "postgrest-only",
    removes: "the PostgREST-only setting, so the service parses nestjsx parameters again",
    rules: ["R7"],
    legs: ["jwt"],
    typescript: [[TS.controllers, /dialects: \[["']postgrest["']\],/g, ""]],
  },
  {
    id: "relation-tenant-check",
    removes: "the tenant check on the relations a request loads",
    rules: ["R7"],
    legs: ["jwt"],
    typescript: [[TS.relations, /if \(refused\) \{/, "if (false) {"]],
    python: [[PY.auth, /refused = relation_refused\(auth, root, path\)/, "refused = None"]],
    go: [[GO.auth, /if to\.Scoped && !skips\(to\) && !inTenant \{/, "if false && to.Scoped && !skips(to) && !inTenant {"]],
  },
  {
    id: "relation-row-tenant",
    removes: "the tenant condition on the rows a same-tenant relation loads",
    rules: ["R7"],
    legs: ["jwt"],
    typescript: [[TS.relations, /join\.on = \[\s*\.\.\.\(join\.on \?\? \[\]\),\s*\{ field, operator: "\$eq", value \},?\s*\];/, ""]],
    python: [[PY.auth, /return _tenant_conditions\(target, values\) \+ nested_conditions\(auth, hop\[0\], target\)/, "return []"]],
    go: [[GO.auth, /load\.Conds = append\(\[\]interface\{\}\{where\}, args\.\.\.\)/, "_ = args"]],
  },
  {
    id: "list-scope-filter",
    removes: "the $in condition the @CrudAuth filter builds from a list of allowed values",
    rules: ["R30"],
    legs: ["jwt"],
    typescript: [[TS.controllers, /return value\.length \? { \$in: value } : { \$isnull: true, \$notnull: true };/g, "return undefined;"]],
  },
  {
    id: "list-scope-writes",
    removes: "the check that a write body names a value in the caller's list",
    rules: ["R30"],
    legs: ["jwt"],
    typescript: [[TS.scope, /this\.checkListScopes\(request, entityType, scopeConfig, method, path\);/, ""]],
  },
  {
    id: "list-scope-relation",
    removes: "the $in condition on the rows a same-tenant relation loads for a list of allowed values",
    rules: ["R30"],
    legs: ["jwt"],
    typescript: [[TS.relations, /join\.on = \[\s*\.{3}\(join\.on \?{2} \[]\),\s*{ field, operator: "\$in", value },?\s*];/, ""]],
  },
  {
    id: "reference-check",
    removes: "the check that a foreign key in a body names a row the caller can read",
    rules: ["R8"],
    legs: ["jwt"],
    typescript: [[TS.scope, /if \(\s*typeof id === "object" \|\|\s*!\(await readable\(targetRoute, referenced, id, targetScope\)\)\s*\)\s*throw denied\(\);/, ""]],
    python: [[PY.auth, /if found\.scalar\(\) != len\(ids\):/, "if False:"]],
    go: [[GO.auth, /if found != int64\(len\(ids\)\) \{/, "if false {"]],
  },
  {
    id: "tenant-overwrite",
    removes: "the tenant overwrite on create and update",
    rules: ["R8"],
    legs: ["jwt"],
    typescript: [
      [TS.scope, /item\[scope\.field] = value;/, ""],
      [TS.controllers, /persist: \(req: any\) =>\s*(skipScope\(req\)[^?]*\?\s*\{\}\s*:)?/g, "persist: (req: any) => true ? {} :"],
    ],
    python: [[PY.services, /payload\[field\] = value/g, "pass"], [PY.services, /(update|replace)_data\.pop\(field, None\)/g, "pass"]],
    go: [[GO.services, /if err := setFromString\(&item, "\w+", v\); err != nil \{/g, "if err := error(nil); err != nil && v != \"\" {"], [GO.services, /delete\(updates, col\)/g, "_ = col"]],
  },
  {
    id: "relation-to-column",
    removes: "the step that turns a relation object in a body into its foreign key",
    rules: ["R8"],
    legs: ["jwt"],
    typescript: [[TS.scope, /delete item\[key\];\s*if \(id !== undefined\) item\[join\.propertyName\] = id;/, ""]],
  },
  {
    id: "related-rows-check",
    removes: "the check on rows a body lists under a relation",
    rules: ["R8"],
    legs: ["jwt"],
    typescript: [
      [TS.scope, /if \(!scopeConfig\) throw denied\(\);/, ""],
      [TS.scope, /if \(!\(await readable\(targetRoute, primary, id, targetScope\)\)\) throw denied\(\);/, ""],
    ],
  },
  {
    id: "body-id",
    removes: "the steps that drop or refuse a row id sent in a body",
    rules: ["R8"],
    legs: ["jwt"],
    typescript: [
      [TS.scope, /if \(column\.isGenerated \|\| operation !== "create"\) \{\s*delete item\[property\];/, "if (false) {"],
      [TS.scope, /if \(\s*metadata\.primaryColumns\.length > 0 &&\s*Object\.keys\(chosen\)\.length === metadata\.primaryColumns\.length\s*\) \{/, "if (false) {"],
      // @apso/crud-typeorm 1.2.0 holds the same rule for a scoped create: it
      // drops a generated id and refuses an existing key. Turned off in the
      // generated services, which extend its class.
      [TS.services, /(extends TypeOrmCrudService<\w+>\s*\{)/g, "$1\n  protected pins(): boolean { return false; }\n"],
    ],
  },
  {
    id: "parent-check",
    removes: "the check that a row scoped through its parent names a parent of the caller's tenant",
    rules: ["R8"],
    legs: ["jwt"],
    typescript: [[TS.scope, /if \(fk != null && !ids\.some\(\(id: any\) => String\(id\) === String\(fk\)\)\) \{/, "if (false) {"]],
  },
  {
    id: "relations-on-plain-reads",
    removes: "the rule that a relation is loaded only when a request joins it",
    rules: ["R6"],
    legs: ["jwt"],
    python: [["app/autogen/models/*.py", /lazy="raise"/g, 'lazy="selectin"']],
  },
  {
    id: "no-tenant-refused",
    removes: "the refusal of a user with no tenant",
    rules: ["R9", "R27"],
    legs: ["jwt"],
    typescript: [
      [TS.scope, /throw new ForbiddenException\("No tenant in the auth context"\);/g, "return;"],
      [TS.scope, /return false; \/\/ The caller has no tenant, so it owns no scoped rows/, "continue;"],
      [TS.controllers, /filter: \(req: any\) =>\s*(skipScope\(req\)\s*\?\s*\{\}\s*:)?/g, "filter: (req: any) => !req.auth?.workspaceId || skipScope(req) ? {} :"],
    ],
    python: [[PY.services, /(if any\(v in \(None, ""\) for v in values\.values\(\)\):\n\s+)raise HTTPException\([^\n]+\)/g, "$1return {}"]],
    go: [[GO.services, /(if v == "" \{\n\s+)return nil, nil, ErrForbidden/g, "$1return q, nil, nil"]],
  },
  {
    id: "bypass-roles",
    removes: "the limit on which roles skip the tenant scope",
    rules: ["R10"],
    legs: ["jwt"],
    typescript: [
      [TS.scope, /bypassRoles: \[("[^\]]+")\]/g, 'bypassRoles: [$1, "apso-access-no-such-role"]'],
      [TS.controllers, /BYPASS_ROLES: string\[\] = \[("[^\]]+")\]/g, 'BYPASS_ROLES: string[] = [$1, "apso-access-no-such-role"]'],
    ],
    python: [[PY.services, /set\(a\.roles\) & set\(\[("[^\]]+")\]\)/g, 'set(a.roles) & set([$1, "apso-access-no-such-role"])']],
    go: [[GO.services, /hasAnyRole\(a\.Roles, ("[^)]+")\)/g, 'hasAnyRole(a.Roles, $1, "apso-access-no-such-role")']],
  },
  {
    id: "service-caller-scoped-reads",
    removes: "the service caller's exemption from tenant scope on reads",
    rules: ["R10"],
    legs: ["jwt"],
    typescript: [
      [TS.scope, /if \(request\.auth\?\.serviceId\) \{/, 'if (request.auth?.serviceId && request.method !== "GET") {'],
      [TS.controllers, /if \(req\.auth\?\.serviceId\) return true;/g, 'if (req.auth?.serviceId && req.method !== "GET") return true;'],
    ],
    python: [[PY.services, /if a\.service_id:/g, 'if a.service_id and op not in ("find", "get"):']],
    go: [[GO.services, /if a\.ServiceID != "" \{/g, 'if a.ServiceID != "" && op != "find" && op != "get" {']],
  },
  {
    id: "service-caller-unscoped",
    removes: "the service caller's exemption from tenant scope",
    rules: ["R13"],
    legs: ["jwt"],
    typescript: [
      // The whole branch: on a @Scoped route it also sets an empty @ScopeWhere().
      [TS.scope, /if \(request\.auth\?\.serviceId\) \{\s*if \(scoped\) \{\s*request\.apsoScopeWhere = \{\};\s*\}\s*return true;\s*\}/, ""],
      [TS.controllers, /if \(req\.auth\?\.serviceId\) return true;/g, ""],
    ],
    python: [[PY.services, /if a\.service_id:/g, "if False:"]],
    go: [[GO.services, /if a\.ServiceID != "" \{/g, "if false {"]],
  },
  {
    id: "role-check",
    removes: "the role check on a guarded operation",
    rules: ["R11"],
    legs: ["jwt"],
    typescript: [[TS.permission, /if \(rule && !\(await this\.allowed\(request, rule\)\)\) \{/, "if (false) {"]],
    python: [[PY.permission, /if not await \(allowed or _checker\(auth, db\)\)\(rule\):/, "if False:"]],
    go: [[GO.permission, /; ok && !allowed\(r\) \{/, "; ok && false {"]],
  },
  {
    id: "join-role-check",
    removes: "the role check on a joined entity",
    rules: ["R11"],
    legs: ["jwt"],
    typescript: [[TS.permission, /for \(const joined of JOIN_PERMISSIONS\[relation\] \?\? \[\]\)/, "for (const joined of [] as Rule[])"]],
    python: [[PY.permission, /for joined in JOIN_PERMISSIONS\.get\(relation, \[\]\):/, "for joined in []:"]],
    go: [[GO.permission, /for _, r := range joinPermissions\[relation\] \{/, "for _, r := range joinPermissions[relation][:0] {"]],
  },
  {
    id: "grant-tenant",
    removes: "the tenant condition on runtime grants",
    rules: ["R12"],
    legs: ["jwt"],
    typescript: [[TS.permission, /where\.push\(\{ role: In\(roles\), \w+: tenant \}\);/, "where.push({ role: In(roles) });"]],
    python: [[PY.permission, /query = query\.where\(or_\(tenant\.is_\(None\), cast\(tenant, String\) == str\(auth\.workspace_id\)\)\)/, "pass"]],
    go: [[GO.permission, /q = q\.Where\(`\("\w+" IS NULL OR CAST\("\w+" AS text\) = \?\)`, a\.WorkspaceID\)/, "_ = a.WorkspaceID"]],
  },
  {
    id: "failed-key-falls-through",
    removes: "the rule that a failed key is not retried as a user token",
    rules: ["R14"],
    legs: ["jwt"],
    typescript: [[TS.key, /if \(!match\) this\.refuse\(request, WRONG_KEY, "api key not recognised"\);/, "if (!match) return false;"]],
    python: [[PY.auth, /if not matches:\n(\s+)_refuse\(request, WRONG_KEY\)/, "if not matches:\n$1return None"]],
    go: [[GO.auth, /refuse\(c, wrongKey\)\n(\s+)return nil, true/, "return nil, false"]],
  },
  {
    id: "service-token-audience",
    removes: "the check that a service token was issued for this service",
    rules: ["R16"],
    legs: ["no-auth"],
    typescript: [[TS.key, /audience: this\.serviceId,/, ""]],
    python: [[PY.auth, /audience=_SERVICE_ID,\n\s+options=\{"require": \["exp", "iss", "aud", "sub"\]\},/, 'options={"require": ["exp", "iss", "sub"], "verify_aud": False},']],
    go: [[GO.auth, /jwt\.WithAudience\(s\.serviceID\),/, ""]],
  },
  {
    id: "request-log",
    removes: "the request log from the server entry point",
    rules: ["R24"],
    legs: ["no-auth"],
    typescript: [["src/main.ts", /useApsoLogging\(app\);/, ""]],
  },
  {
    id: "mcp-opt-in",
    removes: "the opt-in for MCP tools (delete on Project becomes a tool)",
    rules: ["R21"],
    legs: ["jwt"],
    typescript: [["src/autogen/Project/Project.controller.ts", /@Override\("deleteOneBase"\)/, '@Override("deleteOneBase")\n  @McpTool({ name: "delete_project", description: "not opted in" })']],
    python: [["app/autogen/routers/project.py", /summary="Delete a single Project",\n/, 'summary="Delete a single Project",\n    openapi_extra=mcp_tool("delete_project", "not opted in"),\n']],
    go: [["autogen/routes/mcp.go", /var mcpTools = \[\]MCPTool\{\n/, 'var mcpTools = []MCPTool{\n\t{Name: "delete_project", Description: "not opted in", Method: "DELETE", Path: "/projects/:id", InputSchema: json.RawMessage(`{"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}`)},\n']],
  },
  {
    id: "mcp-token-check",
    removes: "the token check on the MCP endpoint",
    rules: ["R22"],
    legs: ["jwt"],
    typescript: [[TS.key, /verify: \(request: any\) => guard\.authenticate\(request\),/, 'verify: async () => ({ userId: "anyone", roles: [] }),']],
    python: [["app/autogen/mcp.py", /await require_auth\(request, Response\(\)\)/, "pass"]],
    go: [["autogen/routes/mcp.go", /middleware\.AuthMiddleware\(nil\),/, "func(c *gin.Context) { _ = middleware.AuthMiddleware; c.Next() },"]],
  },
  {
    id: "mcp-internal-check",
    removes: "the service caller check on the internal MCP address",
    rules: ["R29"],
    legs: ["no-auth"],
    typescript: [[TS.key, /verify: \(request: any\) => guard\.authenticateInternal\(request\),/, "verify: async () => ({}),"]],
  },
  {
    id: "mcp-external-key",
    removes: "the removal of API key headers from a tool call on the external MCP address",
    rules: ["R29"],
    legs: ["jwt"],
    typescript: [[TS.key, /ignoredHeaders: \["x-api-key", "x-apso-service-token"\],/, ""]],
    python: [["app/autogen/mcp.py", / else \{b"x-api-key", b"x-apso-service-token"\}/, " else set()"]],
    go: [["autogen/routes/mcp.go", /serve\("", true, "x-api-key", "x-apso-service-token"\)/, 'serve("", true)']],
  },
  {
    id: "agent-limit",
    removes: "the refusal of an agent (a token for /mcp) on a route that is not an MCP tool",
    rules: ["R31"],
    legs: ["jwt"],
    typescript: [[TS.permission, /if \(agent && !tool\) {/, "if (false) {"]],
  },
  {
    id: "agent-too-broad",
    removes: "the agent test, so every user token is treated as an agent's",
    rules: ["R32"],
    legs: ["jwt"],
    typescript: [[TS.permission, /const agent = Boolean\(request\.apso\?\.mcp\) \|\| request\.auth\?\.mcp === true;/, "const agent = Boolean(request.apso?.mcp) || request.auth?.mcp !== undefined;"]],
  },
  {
    id: "mcp-internal-user-token",
    removes: "the removal of the Authorization header on the internal MCP address (a user's token becomes a credential there)",
    rules: ["R29"],
    legs: ["jwt"],
    python: [["app/autogen/mcp.py", /\{b"authorization"\} if suffix else/, "set() if suffix else"]],
    go: [["autogen/routes/mcp.go", /serve\(mcpInternal, internalIssuer != "", "Authorization"\)/, 'serve(mcpInternal, internalIssuer != "")']],
  },
  {
    id: "storage-no-policy",
    removes: "the refusal of a file tool operation that no storage policy names",
    rules: ["R36"],
    legs: ["storage-policies"],
    typescript: [[TS.storage, /if \(policies\.length === 0\) \{/, "if (policies.length === 0) {\n    return { allow: true };"]],
    python: [[PY.storage, /raise StorageError\(\s*f'No storage policy of bucket [^\n]*\n(?:\s*\)\n)?/, "return None\n"]],
    go: [[GO.storage, /return storageAccess\{\}, storageRefusal\(bucket, operation\)/, "return storageAccess{all: true}, nil"]],
  },
  {
    id: "storage-signed-in",
    removes: "the signed-in condition of a storage policy (it permits nobody)",
    rules: ["R37"],
    legs: ["storage-policies"],
    typescript: [[TS.storage, /policy\.condition\.type === ["']signed-in["']/, "false"]],
    python: [[PY.storage, /condition\["type"\] == "signed-in" for condition in conditions/, "False for condition in conditions"]],
    go: [[GO.storage, /if policy\.signedIn \{/, "if policy.signedIn && false {"]],
  },
  {
    id: "storage-folder",
    removes: "the check that a file name is in a folder of the user",
    rules: ["R38"],
    legs: ["storage-policies"],
    typescript: [[TS.storage, /const \[folder, \.\.\.rest\] = request\.name\.split\(["']\/["']\);/, "return { allow: true };\n  $&"]],
    python: [[PY.storage, /return bool\(rest\) and first in folders and/, "return bool(rest) or"]],
    go: [[GO.storage, /if strings\.HasPrefix\(name, folder\+"\/"\) \{/, 'if folder != "" {']],
  },
];

/** Rules with no removal, and why. A rule marked enforced must be here or in MUTATIONS. */
export const NOT_BREAKABLE = {
  R15: "Enforced by the platform gateway token exchange and verified in deployed mode (apso test access --url) and local platform-mode cases.",
  R17: "Enforced by the platform gateway header overwrite and the guard's signature verification; verified in deployed mode and auth-smoke.",
  R18: "Enforced by the platform gateway pass-through for requests with no key; verified in deployed mode and local platform-mode cases.",
  R19: "Enforced by the platform gateway CORS configuration, not generated service code; verified in deployed mode (apso test access --url).",
  R20: "Enforced by platform IAM/database isolation and the engine deploy-time guard check; verified in deployed mode, build-engine, platform-infra, and auth-smoke.",
  R33: "Covered with the generated guard active. The PGlite cases compare tenant, global and token permissions with role defaults, and auth-smoke checks the same operation across tenants.",
  R23: "A tool call is the REST route run through the app's own HTTP pipeline: inside @apso/mcp in TypeScript, and as an in-memory request to the app in Python and Go. There is no separate tool path to remove a check from.",
  R25: "What a log line holds is decided inside @apso/logging, a library. The generated guards hand it the caller and the reason, never a credential, so there is no generated redaction to remove.",
  R26: "Enforced by `apso generate`, not by generated code. The suite's cases run the CLI; test/lib covers the check itself.",
  R34: "The OAuth scope cases verify admission and refusal with the generated guards active.",
  R35: "The OAuth scope cases verify metadata and challenges from the published MCP library.",
};

function expand(project, pattern) {
  let dirs = [project];
  for (const segment of pattern.split("/")) {
    const match = new RegExp(`^${segment.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
    dirs = dirs.flatMap((dir) =>
      fs.existsSync(dir) && fs.statSync(dir).isDirectory()
        ? fs.readdirSync(dir).filter((name) => match.test(name)).map((name) => path.join(dir, name))
        : []
    );
  }
  return dirs;
}

/**
 * Apply the mutation named in AUTH_SMOKE_MUTATION to a freshly generated
 * project. Throws when an edit matches nothing: a removal that no longer
 * applies would otherwise pass for the wrong reason.
 * Returns a function that restores the generated fixture after the check.
 */
export function mutate(project, language) {
  const id = process.env.AUTH_SMOKE_MUTATION;
  if (!id) return () => {};
  const mutation = MUTATIONS.find((m) => m.id === id);
  if (!mutation?.[language]) throw new Error(`no mutation "${id}" for ${language}`);
  const originals = new Map();
  const restore = () => {
    for (const [file, contents] of originals) fs.writeFileSync(file, contents);
  };
  try {
    for (const [pattern, find, replace] of mutation[language]) {
      let changed = 0;
      for (const file of expand(project, pattern)) {
        const before = fs.readFileSync(file, "utf8");
        const after = before.replace(find, replace);
        if (after !== before) {
          if (!originals.has(file)) originals.set(file, before);
          fs.writeFileSync(file, after);
          changed += 1;
        }
      }
      if (changed === 0) throw new Error(`MUTATION DID NOT APPLY: "${id}" found nothing to change in ${pattern} (${find})`);
    }
  } catch (error) {
    restore();
    throw error;
  }
  console.log(`==> mutation "${id}" applied: removed ${mutation.removes}`);
  return restore;
}
