# Apso CLI
[![Apso MCP server](https://mcprush.com/badge/apso-mcp/card.svg)](https://mcprush.com/to/apso-mcp?ref=badge)

Define a schema. Get a production API. Keep the code.

Apso generates production-ready backend services from a JSON schema file. You get real framework code (NestJS, FastAPI, or Gin) that you own, run anywhere, and extend with standard patterns. For the complete documentation, see [Apso Docs](https://docs.apso.ai).

## Install

**Homebrew** (macOS / Linux)

```bash
brew install apsoai/tap/apso
# Installed before Homebrew 6? Trust the formula so upgrades work:
# brew trust --formula apsoai/tap/apso
```

**npm**

```bash
npm install -g @apso/cli
```

Requires Node.js 22 or higher.

## MCP Server (AI editor integration)

Apso works as an MCP server inside Claude Code, Cursor, Windsurf, and other MCP-compatible editors. Your AI assistant can design schemas, generate APIs, and deploy backends through conversation.

**Optional file tools**

Each `apso mcp serve` process can access one provisioned storage bucket. This feature requires a platform deployment that supports the storage API.

1. Set `APSO_STORAGE_TARGET` to `<platform>/<workspaceId>/<serviceId>/<environment>/<tenant>/<bucketUUID>` in the MCP process environment. Use `staging` or `prod` for the platform.
2. For file operations, supply a short-lived application JWT in `APSO_STORAGE_APPLICATION_TOKEN`. The platform checks the grants for each call.
3. If an operator needs temporary links, supply their platform session token in `APSO_STORAGE_OPERATOR_TOKEN`. Keep tokens out of project files and tool arguments.
4. Restart the process after a token change.

`list_files` returns object and version IDs. `upload_file` and `download_file` use Base64 for files up to 1 MiB. For upload retries, reuse the original attempt UUID. Require client approval for `delete_file`, which requires a version ID and `confirm: true`. Treat URLs from `create_file_link` as secrets.

This command does not change a deployed service's MCP endpoints.

**Claude Code**

```bash
claude mcp add apso -- apso mcp serve
```

**Cursor / VS Code / Other editors**

Add to your MCP configuration:

```json
{
  "mcpServers": {
    "apso": {
      "command": "apso",
      "args": ["mcp", "serve"]
    }
  }
}
```

**Available tools:**

| Tool | Description |
|------|-------------|
| `design_schema` | Design a database schema from application requirements |
| `validate_schema` | Validate an `.apsorc` schema file |
| `scaffold_api` | Generate API code from schema (TypeScript, Python, or Go) |
| `setup_auth` | Configure authentication (Better Auth, Auth0, Clerk, Cognito, any JWT issuer) |
| `start_dev_server` | Start local dev environment via Docker Compose |
| `deploy_api` | Deploy to the Apso platform |

**Schema edit tools** (from `@apso/schema-tools`) change the project's `.apsorc` one step at a time. Each write is linted with the rules `apso generate` enforces; a change that would add a lint error is rejected and the file is left as it was.

| Tool | Description |
|------|-------------|
| `get_schema`, `describe_entity` | Read the schema outline, or one entity and its relationships |
| `add_entity`, `rename_entity`, `remove_entity` | Entities (relationships and foreign key indexes follow renames and removals) |
| `add_field`, `update_field`, `rename_field`, `remove_field` | Fields (indexes and uniques follow renames and removals) |
| `add_relationship`, `remove_relationship` | Relationships |
| `add_index` | Index or unique index |
| `lint_schema` | Lint report |

**Available resources:**

| Resource | URI | Description |
|----------|-----|-------------|
| Schema reference | `apso://schema-guide` | Schema design guidelines and examples |
| Current schema | `apso://current-schema` | The validated `.apsorc` of your project, as JSON without comments |

## Connect

Authenticate with the Apso platform:

```bash
apso login
```

This opens a browser window for OAuth authentication. For CI/CD environments, use a token:

```bash
apso login --token <api-token>
```

## Quick start

```bash
# Create a new project
apso init --name my-app --language typescript

# Edit .apsorc to define your schema

# Generate code from the schema and create the lock
apso generate --adopt

# Start Postgres and run the API
apso dev
```

Your API is live at `http://localhost:3000` with Swagger docs at `/api`. The generated code lives in `src/autogen/` and is standard NestJS with TypeORM -- no Apso runtime dependency.

For TypeScript services, set `ALLOWED_ORIGINS` to a comma-separated list of full origins, such as `http://localhost:3000` and `https://app.example.com`.

## Querying a generated API

TypeScript, Python and Go services accept only [PostgREST queries](https://docs.postgrest.org/en/v16/references/api/tables_views.html).

```bash
# Filter, choose columns, embed a related row, sort and page
curl -H "x-api-key: $APSO_API_KEY" \
  "http://localhost:3000/Projects?status=eq.open&select=id,title,organization(name)&order=id.desc&limit=20&offset=40"

# Any of several conditions
curl -H "x-api-key: $APSO_API_KEY" "http://localhost:3000/Projects?or=(status.eq.open,title.ilike.*urgent*)"

# Ask for the total
curl -i -H "x-api-key: $APSO_API_KEY" -H "Prefer: count=exact" "http://localhost:3000/Projects?limit=20"
# HTTP/1.1 206 Partial Content
# Content-Range: 0-19/42
```

- A filter is `column=operator.value`. Operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like` and `ilike` (`*` is the wildcard), `in.(a,b)`, `is.null`, `is.not_null`, `is.true`, `is.false`. Put `not.` in front to negate.
- A list is a JSON array. The `Content-Range` response header gives the rows returned, and the total when the request sends `Prefer: count=exact`.
- The default page holds up to 25 rows. If you request an exact count and more rows exist, a partial page returns 206. The maximum `limit` is 100 in TypeScript and 200 in Python and Go.
- A filter on a related row needs the relation in `select`: `select=id,tasks!inner(title)&tasks.title=eq.Ship`.
- PostgREST-only routes return 400 for nestjsx parameters (`filter`, legacy `or`, `join`, `sort`, `s`, `fields`, `page`, `per_page`, `cache`). The error names the PostgREST equivalent.
- MCP list tools accept one filter per column plus `select`, `order`, `limit`, `offset`, `or` and `and`. TypeScript and Go also accept `embedded` for filters on related rows.

Python and Go accept PostgREST only. TypeScript uses PostgREST by default. An existing TypeScript project can set `query.dialects` in `.apsorc` to accept nestjsx during migration. PostgREST-only routes return 400 for the `X-Crud-Dialect: nestjsx` header. See `docs/DIALECTS.md` in `@apso/crud` for supported query features.

## MCP tools on a generated API

Add `mcp` to an entity in `.apsorc` and its routes are served as MCP tools. `"mcp": true` exposes read, create, update and delete. A list such as `["read"]` exposes only those.

A service has two MCP addresses, in TypeScript, Python and Go:

| Address | Who it is for | Credential |
|---------|---------------|------------|
| `/mcp/internal` | Your team, agents and scripts | The service's API key in `x-api-key` |
| `/mcp` | Your app's end users | A token from the sign-in provider in the `auth` block |

- `/mcp/internal` exists whenever an entity has `mcp`. It does not need an `auth` block. A caller there is a service caller: every tool, no tenant scope.
- `/mcp` exists only when `.apsorc` has an `auth` block. A caller there is the signed-in user, under the same scope and permission rules as REST. An API key is not accepted there.

```bash
claude mcp add --transport http my-api http://localhost:3000/mcp/internal --header "x-api-key: $APSO_API_KEY"
```

Set `MCP_RESOURCE_URL` to the public URL of `/mcp` when the service runs behind a proxy. Details are in [docs/access-rules.md](docs/access-rules.md#mcp-addresses).

### File tools for a Python service

A Python service with an `auth` block and storage buckets in `.apsorc` serves file tools at `/mcp`. No entity needs `mcp`.

```json
{ "storage": { "buckets": [{ "name": "invoices", "public": false, "versioning": true }] } }
```

Signed-in users get `upload_file`, `list_files`, `download_file` and `delete_file`. Each call sends tenant `default`. A bucket with no policy refuses each call. Users of different organizations share the same buckets unless a `folder` policy separates them. Python does not support `auth.scopes`; limit operations with bucket `policies`. The service signs its own token for the call, so the sign-in token of the user stays in the service. A file can have a maximum size of 1 MiB. `delete_file` deletes one version. `create_file_link` is for platform operators only.

The platform must supply the variables `APSO_STORAGE_CONFIG` and `APSO_STORAGE_SIGNING_KEY`. Without a valid value for both, the service lists no file tools. After a change to one of them, restart the service. See [Storage tools](docs/access-rules.md#storage-tools-in-python).

### File tools for a Go service

A Go service with an `auth` block and one or more [storage buckets](#storage-declarations) in `.apsorc` serves file tools at `/mcp`. No entity needs `mcp`.

| Tool | Result |
|------|--------|
| `upload_file` | Stores a file of up to 1 MiB and returns its `id` and `versionId` |
| `list_files` | Lists the current version of each file |
| `download_file` | Returns one version of a file of up to 1 MiB, as Base64 |
| `delete_file` | Deletes one version of a file |
| `create_file_link` | Creates a temporary link to one version. For platform operators only |

- Each call sends tenant `default`. A bucket with no policy refuses each call. Users of different organizations share the same buckets unless a `folder` policy separates them. The storage grants belong to the service, not to one user. Go does not support `auth.scopes`; limit operations with bucket `policies`.
- `list_files` gives only the current version. If you need to delete an earlier version, keep the `versionId` from the `upload_file` result.
- The service needs `APSO_STORAGE_CONFIG` and `APSO_STORAGE_SIGNING_KEY` from the platform. Without them it operates with no file tools. After a change to one of them, restart the service.
- An entity tool cannot have the name of a file tool. For example, `apso generate` refuses `"mcp": true` on an entity `File`.

See [Storage tools in Go](docs/access-rules.md#storage-tools-in-go) for the configuration and the operator header.

### File tools for a TypeScript service

A TypeScript service with an `auth` block and exactly one [storage bucket](#storage-declarations) in `.apsorc` serves `upload_file`, `download_file`, `list_files` and `delete_file` to signed-in users at `/mcp`. No entity needs `mcp`. With more than one bucket, the CLI generates no file tools and prints a warning.

To add the tools to an existing service:

1. Declare the bucket in `.apsorc`.
2. Run `apso generate`. It sets `@apso/mcp` to `^0.8.1` and adds the MCP endpoint if it is absent.
3. Run `npm install`.
4. Deploy the service.

- Each call sends tenant `default`. A bucket with no policy refuses each call. Users of different organizations share the same buckets unless a `folder` policy separates them.
- The user needs no storage permission. With `"scopes": true` in the `auth` block, a call needs both a matching bucket policy and the [storage scopes](docs/hosted-storage-upgrade.md#token-claims) of the tool (`storage:upload` and `storage:write`, `storage:list`, `storage:download`, `storage:remove`).
- The service needs `APSO_STORAGE_CONFIG` and `APSO_STORAGE_SIGNING_KEY` from the platform. Without them it operates with no file tools. On your own machine, give the PEM key with real line breaks, not with `\n` text.
- `upload_file` and `download_file` have a limit of 1 MiB for each file.
- `create_file_link` is at `/mcp`. It needs the token of a signed-in user and the platform session of an operator in the `X-Apso-Operator-Token` header. The user needs no storage permission. With `"scopes": true`, the token also needs the scope `storage:download`.

See [Storage tools in TypeScript](docs/access-rules.md#storage-tools-in-typescript) for the rules and the limits.

## Append-only entities

Set `"appendOnly": true` on an entity such as an audit log. Its generated
TypeScript, Python, or Go API lets callers list, read, and add rows. The API
omits PATCH, PUT, and DELETE routes. A duplicate key on insert returns 409.
The `"mcp": true` setting gives read and create tools only.

`apso generate` rejects update and delete permissions or MCP tools for an
append-only entity. It also rejects `CASCADE`, `SET NULL`, and `SET DEFAULT` on
its foreign key `ON DELETE` or `ON UPDATE` actions.

## Commands

| Command | Subcommands | Description |
|---------|------------|-------------|
| [init](#apso-init) | | Create a new project |
| [generate](#apso-generate) | | Generate code from `.apsorc` schema |
| [dev](#apso-dev) | | Start local dev server via Docker Compose |
| [migrate](#apso-migrate) | | Test schema migrations locally with PGlite |
| [deploy](#apso-deploy) | | Deploy to Apso platform |
| [login](#apso-login) | | Authenticate with Apso |
| [logout](#apso-logout) | | Revoke the platform session and clear stored credentials |
| [whoami](#apso-whoami) | | Show current user |
| [link](#apso-link) | | Link project to a platform service |
| [unlink](#apso-unlink) | | Remove platform link |
| [status](#apso-status) | | Show service and build status |
| [logs](#apso-logs) | | View build logs |
| [open](#apso-open) | | Open service dashboard in browser |
| [projects](#apso-projects) | | List services in a workspace |
| [config](#apso-config) | `get`, `set`, `reset` | View or modify CLI configuration |
| [schema](#apso-schema) | `diff`, `push`, `pull`, `validate` | Manage schema sync with platform |
| [storage](#apso-storage-create) | `create`, `list`, `access`, `upload`, `files`, `download`, `link`, `rm` | Manage storage buckets, their access and their files |
| [mcp serve](#mcp-server-ai-editor-integration) | | Start MCP server for AI editors |

## Command reference

### `apso init`

Create a new Apso project from a language-specific template.

```bash
apso init
apso init --name my-app --language typescript
APSO_TOKEN=<token> apso init --name my-app --language python
```

| Option | Description | Default |
|--------|-------------|---------|
| `-n, --name` | Project name | _(prompted)_ |
| `-l, --language` | Target language (`typescript`, `python`, `go`) | _(prompted)_ |
| `--schema` | Use this `.apsorc` as the schema of the new project. The file must be plain JSON without comments | _(template schema)_ |

`apso init` registers every new service with Apso, so it needs a login. Run `apso login` first, or set `APSO_TOKEN` for CI and scripts. A headless run (CI, an agent, no TTY) also needs an active workspace: run `apso use <slug>` first. `apso init` lets you create a new project or clone an existing one from the platform. It writes the service's `serviceName`, `serviceId` and `workspaceId` into `.apsorc`, and `apso link` does the same.

Commands that work on an existing project (`generate`, `migrate`, `dev`) stay offline and need no login.

### `apso generate`

Generate backend code from the `.apsorc` schema file.

```bash
apso generate
apso generate --language python
apso generate --skip-format
apso generate --force
```

| Option | Description | Default |
|--------|-------------|---------|
| `-l, --language` | Target language (`typescript`, `python`, `go`) | _(from .apsorc or prompted)_ |
| `--skip-format` | Skip Biome formatting after generation (TypeScript only) | `false` |
| `--force` | Write the generated code over files in `autogen/` that were changed by hand, or over a lock that is not valid, and list each discarded change | `false` |
| `--adopt` | On a project with no `.apso/autogen.lock`, write the generated code over files that differ and create the lock | `false` |

Generated files are placed in `src/autogen/`. These files are overwritten on each run. Place custom code in `src/extensions/` to avoid losing changes.

`apso generate` records the sha256 of each generated file in `.apso/autogen.lock`. Commit this file. If a file in `autogen/` was changed, added or deleted by hand since the last run, the command stops before it writes anything and shows each file with a short diff. Put schema changes in `.apsorc` and behavior in `src/extensions/` (`app/extensions/` for Python, `extensions/` for Go), or run with `--force` to discard the changes. On a project that has no lock yet, the first run writes it when every generated file matches; otherwise run with `--adopt`.

For TypeScript, the CLI formats `src/autogen` with its bundled Biome config (double quotes, line width 100, 2-space indent). Running another formatter over that directory rewrites every file on each regeneration. If your project uses Prettier, add `src/autogen` to `.prettierignore`:

```text title=".prettierignore"
src/autogen
```

### `apso dev`

Start the local development server using Docker Compose.

```bash
apso dev
apso dev --build
apso dev --detach
```

| Option | Description | Default |
|--------|-------------|---------|
| `--build` | Rebuild images before starting | `false` |
| `-d, --detach` | Run containers in the background | `false` |

Requires Docker and Docker Compose. Looks for `docker-compose.yml` in the current directory.

### `apso migrate`

Write the migration for a schema change without losing data. `apso migrate` regenerates the code, compares `.apsorc` with the deployed schema, and asks about every change whose intent the schema can't show: was a missing field renamed or dropped, how does a field split, what replaces a removed enum value, what do existing rows get for a new required field. It then writes the migration from your answers (a TypeORM migration for TypeScript, an Alembic revision for Python, a goose file for Go), saves the answered plan beside it, and tests it on a local PGlite copy of the deployed schema.

```bash
apso migrate --baseline deployed.apsorc     # first time: the .apsorc that is deployed
apso migrate                                # later runs find the baseline from the last migration
apso migrate --answer field:Contact.phone=rename:mobilePhone
apso migrate --seed seed.sql --check checks.sql
```

In a terminal it asks each question. Without one (or with `--json`) it prints the open questions as JSON and exits 2, so a coding agent can answer them with `--answer` or in `.apso/migration-plan.json` and run it again. The same answers always produce the same SQL.

If you rename an entity, set `"renamedFrom": "OldName"` on it. `apso migrate` then suggests the rename, also when its fields changed in the same step, and asks about the fields after you answer.

The steps are also separate commands: `apso migrate plan`, `apso migrate generate` and `apso migrate verify`. `apso migrate sandbox` is the older snapshot preview on an empty database (`--apply`, `--reset`, `--sql`).

### `apso deploy`

Deploy the linked service to the Apso platform. Runs a local migration check before deploying.

```bash
apso deploy
apso deploy --yes
apso deploy --skip-migrate
apso deploy --no-wait
```

| Option | Description | Default |
|--------|-------------|---------|
| `-y, --yes` | Skip confirmation prompt | `false` |
| `--skip-migrate` | Skip local migration validation. A deploy that pushes code still checks the `storage` declaration | `false` |
| `--no-wait` | Trigger deploy without waiting for completion | `false` |

If schema changes are detected, `apso deploy` shows the migration SQL and asks for confirmation before proceeding. If the migration fails locally, the deploy is blocked.

### `apso login`

Authenticate with the Apso platform via browser-based OAuth or API token.

```bash
apso login
apso login --token <api-token>
```

| Option | Description |
|--------|-------------|
| `-t, --token` | API token for non-interactive login (CI/CD) |

### `apso logout`

Revoke the platform session and clear the stored credentials.

```bash
apso logout
```

If the platform does not revoke the session, the command prints a warning and still clears the stored credentials. The command does not revoke `APSO_TOKEN`.

### `apso whoami`

Display information about the current authenticated user and linked project.

```bash
apso whoami
```

### `apso link`

Link the current project to a platform service.

```bash
apso link
apso link --workspace my-team --service my-api
apso link --force
```

| Option | Description |
|--------|-------------|
| `-w, --workspace` | Workspace slug |
| `-s, --service` | Service slug |
| `-f, --force` | Overwrite existing link without confirmation |

### `apso unlink`

Remove the link between the current project and the platform.

```bash
apso unlink
```

### `apso status`

Show the current service and latest build status.

```bash
apso status
```

### `apso logs`

View build logs for the linked service.

```bash
apso logs
apso logs <build-id>
```

### `apso open`

Open the service dashboard or API endpoint in the browser.

```bash
apso open
```

### `apso projects`

List services in a workspace.

```bash
apso projects
```

### `apso config`

View or modify CLI configuration.

```bash
apso config                        # Show all settings
apso config get apiUrl             # Get a specific value
apso config set verbose true       # Set a value
apso config reset                  # Reset to defaults
```

**Configuration keys:**

| Key | Type | Description |
|-----|------|-------------|
| `apiUrl` | string | Platform API URL |
| `webUrl` | string | Platform web URL |
| `verbose` | boolean | Enable verbose output |
| `noColor` | boolean | Disable colored output |
| `telemetryDisabled` | boolean | Opt out of anonymous telemetry (or `apso config set telemetry off`) |
| `defaultWorkspace` | string | Default workspace slug |

Boolean values accept `true`/`false` or `1`/`0`.

Environment variables override config file values:

| Variable | Overrides |
|----------|-----------|
| `APSO_API_URL` | `apiUrl` |
| `APSO_WEB_URL` | `webUrl` |
| `APSO_DEBUG=true` | `verbose` |
| `NO_COLOR` or `APSO_NO_COLOR=true` | `noColor` |
| `APSO_TELEMETRY=0` / `DO_NOT_TRACK=1` | `telemetryDisabled` |

The `apso storage` commands send requests directly to the platform server. The CLI selects that server from `apiUrl`. For a local server, or for an `apiUrl` that is not an Apso web app, set `APSO_SERVER_URL` to the platform server URL. The CLI sends your login token to that server, so use only a server that you trust.

Use an HTTPS origin for `APSO_SERVER_URL`. HTTP is permitted on `localhost`, `127.0.0.1`, or `[::1]`. The URL cannot contain credentials, a path, a query, or a fragment. Token refresh uses the configured web app.

### `apso schema`

Manage schema synchronization between local `.apsorc` and the platform.

```bash
apso schema validate     # Validate local schema
apso schema diff         # Show diff between local and remote
apso schema push         # Push local schema to platform
apso schema pull         # Pull remote schema to local
```

### `apso storage create`

Create a private storage bucket for the linked service. The command uses your Apso login and needs no storage provider key.

```bash
apso storage create invoices
apso storage create invoices --env staging --tenant acme
apso storage create invoices --json
```

| Option | Description | Default |
|--------|-------------|---------|
| `--env` | Environment to target (`production` or `staging`) | `production` |
| `--tenant` | Tenant key that owns the bucket | `default` |
| `--private` | Create a private bucket. Each new bucket is private, with or without this option | `false` |
| `--json` | Output as JSON | `false` |

If a private bucket with the same name exists, the command succeeds and returns that bucket. If the bucket has public access, the command fails and does not change it.

### `apso storage list`

List the storage buckets of the linked service.

```bash
apso storage list
apso storage list --env staging --tenant acme
apso storage list --json
```

| Option | Description | Default |
|--------|-------------|---------|
| `--env` | Environment to target (`production` or `staging`) | `production` |
| `--tenant` | Tenant key that owns the buckets | `default` |
| `--json` | Output as JSON | `false` |

### `apso storage access`

Change one storage bucket of the linked service to public or private access. This is a bucket setting, so it applies to all the files in the bucket. A workspace Owner or Admin with deploy access is necessary.

```bash
apso storage access invoices --public
apso storage access invoices --public --yes
apso storage access invoices --private --env staging --tenant acme
apso storage access invoices --private --json
```

| Option | Description | Default |
|--------|-------------|---------|
| `--public` | Permit public read access to the files in the bucket | |
| `--private` | Remove public read access from the bucket | |
| `--yes`, `-y` | Skip the confirmation prompt for public access | `false` |
| `--env` | Environment to target (`production` or `staging`) | `production` |
| `--tenant` | Tenant key that owns the bucket | `default` |
| `--json` | Output as JSON | `false` |

Use one of `--public` and `--private`. The command asks for a confirmation before it changes a bucket to public access. If the terminal is not interactive, `--public` also needs `--yes`. A change to private access needs no confirmation.

### `apso storage upload`

Upload one local file to a storage bucket of the linked service. Only a workspace Owner or Admin with deploy access can use this command. The command uses your Apso login and needs no storage provider key.

```bash
apso storage upload invoices reports/january.pdf
apso storage upload invoices reports/january.pdf --env staging --tenant acme
apso storage upload invoices reports/january.pdf --json
```

| Option | Description | Default |
|--------|-------------|---------|
| `--env` | Environment to target (`production` or `staging`) | `production` |
| `--tenant` | Tenant key that owns the bucket | `default` |
| `--json` | Output as JSON | `false` |

The name in the bucket is the last part of the local path. The name cannot contain `%`, a backslash or a control character. If the bucket has a file with that name, the upload makes a new version of the file. The platform server accepts files of up to about 4.5 MB.

If an upload does not complete, run the same command again. The CLI continues the same attempt, so the server does not store a duplicate version. For this purpose, the CLI keeps a random identifier in `~/.apso/storage-uploads/` until the upload is complete.

### `apso storage files`

List all the files of a storage bucket with their size in bytes and the time of their last change. Only a workspace Owner or Admin with deploy access can use this command.

```bash
apso storage files invoices
apso storage files invoices --env staging --tenant acme
apso storage files invoices --json
```

| Option | Description | Default |
|--------|-------------|---------|
| `--env` | Environment to target (`production` or `staging`) | `production` |
| `--tenant` | Tenant key that owns the bucket | `default` |
| `--json` | Output as JSON | `false` |

### `apso storage download`

Download a stored file of the linked service. Only a workspace Owner or Admin with deploy access can use this command.

```bash
apso storage download invoices 2026/january.pdf
apso storage download invoices 2026/january.pdf --out copy.pdf --yes
apso storage download invoices 2026/january.pdf --env staging --tenant acme --json
```

| Option | Description | Default |
|--------|-------------|---------|
| `--out` | Local path to write | The text after the last `/` of the file name, in the current directory |
| `--env` | Environment to target (`production` or `staging`) | `production` |
| `--tenant` | Tenant key that owns the bucket | `default` |
| `--yes`, `-y` | Replace an existing local file without a prompt | `false` |
| `--json` | Output as JSON | `false` |

If the local file exists, the command asks before it replaces the file. With `--json`, or without a terminal, add `--yes`. The existing file stays until the download is complete. If the download fails, the command removes the partial file.

### `apso storage link`

Create an expiring link for a stored file. Only a workspace Owner or Admin with deploy access can use this command. Each person who has the link can download the file until the link expires.

```bash
apso storage link invoices 2026/january.pdf --expires 1h
apso storage link invoices 2026/january.pdf --expires 7d --env staging --tenant acme
apso storage link invoices 2026/january.pdf --expires 1h --json
```

| Option | Description | Default |
|--------|-------------|---------|
| `--expires` | Lifetime of the link (`15m`, `1h`, `1d` or `7d`) | Required |
| `--env` | Environment to target (`production` or `staging`) | `production` |
| `--tenant` | Tenant key that owns the bucket | `default` |
| `--json` | Output as JSON | `false` |

### `apso storage rm`

Remove one file from a storage bucket of the linked service. The command removes the file and all its versions, and you cannot undo this. It does not remove a bucket. A workspace Owner or Admin with deploy access is necessary.

```bash
apso storage rm invoices 2026/january.pdf
apso storage rm invoices 2026/january.pdf --yes
apso storage rm invoices 2026/january.pdf --env staging --tenant acme
apso storage rm invoices 2026/january.pdf --yes --json
```

| Option | Description | Default |
|--------|-------------|---------|
| `--yes`, `-y` | Skip the confirmation prompt | `false` |
| `--env` | Environment to target (`production` or `staging`) | `production` |
| `--tenant` | Tenant key that owns the bucket | `default` |
| `--json` | Output as JSON | `false` |

The file name must be the full, exact name. The command asks for a confirmation before it removes the file. With `--json`, or if the terminal is not interactive, add `--yes`.

## Global options

These options work with any command:

```bash
apso [command] --help       # Show command help
apso [command] --version    # Show CLI version
```

## Telemetry & privacy

The CLI sends anonymous usage data so we can see which commands are used and
prioritize accordingly. It is opt-out and carries no personal data.

**What is collected:** command name (`generate`, `init`, `deploy`, …), CLI
version, OS and architecture, Node version, command duration and success, and
an anonymous install id (a random UUID stored in your CLI config — not derived
from any machine identifier). If you are logged in, events attribute to your
Apso account, the same as the web app.

**What is never collected:** your source code, your `.apsorc` or schema
contents, file paths, environment variable values, or any other file contents.

**Opt out** any of these ways:

```bash
apso config set telemetry off     # persisted in your CLI config
export APSO_TELEMETRY=0            # per-shell
export DO_NOT_TRACK=1             # honors the consoledonottrack.com standard
```

On first run the CLI prints a one-time notice pointing at these opt-outs.
See [`docs/telemetry.md`](docs/telemetry.md) for full detail. Aggregate
public download stats (npm/PyPI) are available via `node scripts/usage-stats.mjs`.

## Supported languages

| Language | Framework | ORM | Status |
|----------|-----------|-----|--------|
| TypeScript | NestJS | TypeORM | Stable |
| Python | FastAPI | SQLAlchemy | In development |
| Go | Gin | GORM | In development |

## Contribute

```bash
git clone https://github.com/apsoai/cli.git
cd cli
npm install
npm run build
```

To run commands from the local build:

```bash
./bin/run generate
./bin/run migrate --sql
```

To develop continuously:

```bash
npm run build    # Rebuild after changes
npm link         # Make 'apso' command available globally
```

### Testing

```bash
npm run test             # Run all tests
npm run test:watch       # Watch mode
npm run test:cov         # Coverage report
```

### Debugging

```bash
env DEBUG=* ./bin/run generate
```

## License

MIT

## Storage declarations

The optional `storage` block declares bucket metadata in `.apsorc`.

```json
{
  "storage": {
    "buckets": [
      { "name": "invoices", "public": false, "versioning": true }
    ]
  }
}
```

Each bucket requires a unique `name` with 1 to 80 Unicode code points and at least one non-whitespace character.
The CLI preserves the exact name.
The optional `public` flag defaults to false.
The optional `versioning` flag accepts a boolean.
If `versioning` is absent, the CLI makes no versioning request.
Only `buckets`, `name`, `public`, `versioning`, and `policies` are permitted at their respective levels.

The optional `policies` list declares which application users can use the files of a bucket.

```json
{
  "storage": {
    "buckets": [
      {
        "name": "invoices",
        "policies": [
          { "operations": ["download"], "condition": { "type": "signed-in" } },
          { "operations": ["upload", "list", "download", "remove"], "condition": { "type": "folder", "claim": "sub" } }
        ]
      }
    ]
  }
}
```

- Each policy requires `operations` and `condition`, and permits no other field.
- `operations` contains one or more of `upload`, `list`, `download`, and `remove`.
- The condition `signed-in` permits any user with a verified token. It has no other field.
- The condition `folder` permits a file when its first folder equals the named `claim` of the user. `claim` requires at least one non-whitespace character, and the CLI preserves the exact name.
- If a bucket has more than one policy, one policy that permits the call is sufficient.
- An absent or empty `policies` list gives no user access.
- The platform records no uploader, so there is no owner condition.

Generated TypeScript, Python and Go services enforce these policies on each file tool call from a signed-in user (rules R36 to R38 in `src/lib/access/rules.json`). A bucket with no policy refuses each call.

Provider credentials never belong in `.apsorc`.
The CLI cannot find a credential in a valid bucket name.

To add storage tools to a deployed service, see [Add hosted storage tools to an existing service](docs/hosted-storage-upgrade.md).

Validate the declaration with `apso schema validate --local`.
Code generation preserves the declaration and makes no provider request.
Declaration removal never requests data deletion for buckets, objects, or versions.
These declarations do not perform provider operations.

If you run a command in a subdirectory of your home directory, the CLI does not use `~/.apsorc` as the project file.
The CLI ignores storage from `~/.apsorc`.
Commands such as `apso generate` continue to merge the other properties of `~/.apsorc`.
If your project is in the home directory, run its commands from the home directory.

`apso init --schema` requires plain JSON without comments, because it writes the service identity into the new `.apsorc`.

If the remote schema omits storage, `apso schema pull` retains local storage and reports this action.
An explicit remote empty `buckets` array replaces the local declaration with that empty array.
A subsequent `apso schema push` publishes the retained declaration on the platform.
