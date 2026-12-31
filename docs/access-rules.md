# Access rules

Every generated service follows one numbered list of access rules: who may call, which tenant's rows a caller sees, what a role may do, how API keys and MCP tools behave. The list is tracked in [apsoai/cli#208](https://github.com/apsoai/cli/issues/208).

## Where things live

| What | Where |
|---|---|
| The rule list (id, rule, status per language) | `src/lib/access/rules.json` |
| The cases that follow from a schema | `src/lib/access/cases.ts` |
| The fixed-schema cases and the CI run | `scripts/auth-smoke.mjs` |
| The removals for the break-each-rule job | `scripts/access-mutations.mjs` |
| The owner's command | `apso test access` |

`rules.json` is the only place a rule is written. To correct a rule, edit it there.

## How a rule is proven

The suite talks to a running service over HTTP only, so the same cases prove TypeScript, Python and Go. Each rule has one status per language:

- `enforced`: the service enforces it. The suite must run a case for it.
- `refused`: `apso generate` refuses the feature for that language. The suite must run a case that shows the refusal.
- `pending`: not built yet. `issue` names the work that builds it.
- `na`: does not apply.

Every case label starts with the rule it proves, for example `[R7] Project: or names the other tenant`. A run ends with a table of results per rule. A run fails when a case names no rule, names a rule that is not on the list, or when a rule marked `enforced` or `refused` ran no case. `npm test` checks the same from the source, without starting a service.

## A tenant scope with no tenant claim

`apso generate` and `apso schema validate` print a warning, and still succeed, for each sign-in provider that maps no tenant claim while an entity is tenant-scoped. What is guaranteed is at run time (R9, R27): a token with no tenant gets the "no tenant" 403 on tenant-scoped entities, in every language.

### Narrow the scope from an extension

A TypeScript service with sign-in can register a `ScopeContextResolver` in `src/extensions/`. Import the extension module from the app module. The CLI leaves the extension file in place on each generate.

```ts
import { Module } from '@nestjs/common';
import { SCOPE_CONTEXT_RESOLVER, ScopeContextResolver } from '../autogen/guards';
import { FacilityGrantService } from './facility-grant.service';

@Module({
  providers: [
    FacilityGrantService,
    {
      provide: SCOPE_CONTEXT_RESOLVER,
      inject: [FacilityGrantService],
      useFactory: (grants: FacilityGrantService): ScopeContextResolver => ({
        resolve: async (auth) => ({
          facilityId: await grants.availableFacilities(auth.userId),
        }),
      }),
    },
  ],
})
export class ScopeContextModule {}
```

Register one singleton provider. It receives a copy of the authenticated caller. Return a string, a finite number, or a list for each key to narrow. The result intersects with the existing scope for that key. For example, if the caller can access facilities A and B, a resolver result of B permits only B.

An omitted key preserves the existing scope. An empty list returns no rows and refuses writes for that scope. A caller without a tenant still receives 403. If the resolver throws or returns an invalid result, the service returns 403 before scope checks can read or write entity rows.

The service calls the resolver once per signed-in request. Service callers skip it. Generated routes, relations and extension repositories use the same result.

## Relations

The tenant filter limits the entity a request starts from. Which relations a request may load on top of that is one rule, built from one table (`relationScopes` in `src/lib/guards.ts`) and checked in one place per language:

| Language | Where |
|---|---|
| TypeScript | `guards/relations.interceptor.ts`, on every controller after the request is parsed |
| Python | `relation_refused` in `auth.py`, called by the query builder for every relation a request names. Every relation is `lazy="raise"` in the model, so one loads only when a request names it, and a response carries only the relations its query loaded. |
| Go | `RelationLoads` in `middleware/auth.go`, called where the query preloads relations |

A `select` embed is the only way to load a relation in every language.

A user caller may load a relation onto a tenant-scoped entity when it holds a role that skips that entity's scope, or when it is limited to its tenant on the entity the relation starts from and the target is scoped by the same keys (`Project.tasks`). Any other load answers 403, for a `select` embed and every nesting depth. A filter or sort on a related entity's field needs the relation loaded, so it meets the same check. A service caller is not limited. In TypeScript the same place checks `permissions.read` of the related entity (R11).

A same-key relation does not rely on the stored foreign key. The rows it loads are limited to the caller's tenant by the target's own `scopeBy` fields: as a condition on the join in TypeScript (so a filter or sort on the related entity's fields, an `!inner` embed and the count in `Content-Range` meet it too), on the relation's own query in Python (`relation_conditions`) and on the preload in Go. A row whose foreign key names another tenant's row, for example one a service caller wrote, loads that relation as empty. The exception is a target scoped through a parent (`project.organizationId`, TypeScript only), which has no tenant column of its own: it counts as same-key only when loaded from that parent through the one relation between the two, and is refused with 403 from anywhere else.

## Writes

The tenant on a write always comes from the caller (R8), and a user caller is limited to its tenant on every operation (R6). No schema option turns either off: `apso generate` and `apso schema validate` refuse `scopeOptions.injectOnCreate` and `scopeOptions.enforceOn`. A caller that must set another tenant or work across tenants is a service caller (API key). `scopeOptions.bypassRoles` names roles that skip an entity's scope entirely (R10).

A scope on an id must be explicit. When `auth` is set, an entity with `"scopeBy": "id"`, or with a path that ends in `.id` (`user.id`), needs `"scopeOptions": { "idIs": "user" }` for the caller's user ID or `{ "idIs": "tenant" }` for the caller's tenant ID. The setting is on the entity that has the `scopeBy`. Without it, `apso generate` and `apso schema validate` stop. They also stop when one entity has more than one scope on an id, because one value cannot name two IDs: use the link keys instead (`["userId", "organizationId"]`). A single `request.scope.id` is not read for a scope on an id. A list on `request.id` applies to each scope on an id, for user and for tenant. The rule is the same in TypeScript, Python and Go.

A foreign key in a write body must name a row the caller could read. This holds on create, bulk create, update and replace, for every foreign key that points at a tenant-scoped entity, whether the body sends the column (`projectId`), the relation as an object, or a list under a to-many relation. Otherwise the write is refused with 403, the same answer as for a parent outside the tenant. A key set to null is accepted. A service caller, and a role that skips the target entity's scope, are not checked. Each referenced row is looked up once per request: one lookup per distinct row in TypeScript, one query per referenced entity in Python and Go.

| Language | Where |
|---|---|
| TypeScript | `checkBody` in `guards/scope.guard.ts`, with the same `verifyResourceAccess` lookup that reads by id use |
| Python | `check_references` in `auth.py`, called by each service's create, bulk create, update and replace |
| Go | `CheckReferences` in `middleware/auth.go`, called by each service's create and update |

## A scope value that is a list

A direct `scopeBy` field can hold a list of the values a caller may use (R30, [apsoai/cli#293](https://github.com/apsoai/cli/issues/293), TypeScript only). When the caller's value for the field is an array, for example `request.facilityId = ["f1", "f2"]` set by your own middleware, the caller reads and writes only rows whose field is in the list:

- a list, a count, a filter, an `or` group and an embed onto an entity scoped by the same keys return no other rows
- a get, update or delete of another row is refused with 403
- a create or a replace must name a value in the list; an update may leave the field out, and the row keeps its value
- a value outside the list, or one that is not a string or a number (`null`, an array, an object), is refused with 403, as is a foreign key to a row outside the list
- an empty list matches no rows and refuses every single-row request and write

Every other `scopeBy` field keeps its single value and is still set from the caller (R8). Service callers and `scopeOptions.bypassRoles` are not limited. A nested path (`task.facilityId`) does not take a list: a list there is refused with 403. `scopeValue` in `guards/scope.guard.ts` reads the value for the guard, the controllers' filter and the relation check alike.

## Custom routes

The scope guard finds the entity of a generated route from the first segment of its path (`/Projects/:id` is `Project`). A hand-written controller in `src/extensions/` whose path names no generated route gets no tenant check. An undecorated custom route is checked only when its first path segment is a generated entity route, as `/Invoices/:id/approve` is.

Mark such a route with `@Scoped('<Entity>')` from `autogen/guards`, and pass `@ScopeWhere()` into every query the handler runs, a read of one row by the route's key included:

```ts
import { Controller, Get, Param } from '@nestjs/common';
import { DataSource, FindOptionsWhere } from 'typeorm';
import { Scoped, ScopeWhere } from '../autogen/guards';

@Controller('reports/projects')
@Scoped('Project')
export class ProjectReportsController {
  constructor(private dataSource: DataSource) {}

  @Get()
  list(@ScopeWhere() where: FindOptionsWhere<any>) {
    return this.dataSource.getRepository('Project').find({ where });
  }

  @Get(':projectId/summary')
  @Scoped('Project', { key: { projectId: 'id' } })
  summary(@ScopeWhere() where: FindOptionsWhere<any>, @Param('projectId') projectId: string) {
    return this.dataSource.getRepository('Project').findOne({ where: { ...where, id: Number(projectId) } });
  }
}
```

The route then gets the checks of the entity's generated routes. A row it names by key must be in the caller's tenant (R6), a write takes the caller's tenant whatever the body says and may not point at another tenant's rows (R8), a caller with no tenant gets 403 (R9), and the entity's bypass roles and service callers pass (R10). On a class the decorator covers every handler, and a handler's own `@Scoped` wins over the class's.

- The route params must name the whole key of the entity. By default that is the key its generated routes use (`:id`). Map other names with the `key` option, as above. The option must map a param onto every key column, each once; `{ key: {} }` or a map to a non-key column such as `title` throws when the class is defined. A decorated request with path params that do not name the whole key gets 403 `The route does not name the key of <Entity>` before the handler runs.
- A decorated request that names the whole key is a request for that row, whatever the method. `POST /reports/projects/:id/archive` is checked as a change to that project.
- `@ScopeWhere()` gives the caller's tenant as a TypeORM where clause: the scope fields for a direct scope, and the parent ids for a nested one (`project.organizationId`). It is empty for a service caller and a bypass role. On a route without `@Scoped` it answers 500, so a list query never runs unfiltered. A read by key takes it too (`{ ...where, id }`): the guard checks the row in its own query, and a service caller can move the row to another tenant before the handler reads it.
- The guard writes the tenant fields into the request body. A DTO validated with `whitelist` or `forbidNonWhitelisted` must allow them.
- `@Scoped` applies the tenant scope only. It does not apply entity permissions (`@Permission` and `permissions` in `.apsorc`, R11) or the relation load checks, and it does not filter a query the handler runs itself.
- An entity name that is not tenant-scoped, such as a typo, throws when the controller class is defined: `@Scoped('Projct'): Projct is not a tenant-scoped entity`. The service stops before it listens.

## Tenant-scoped access in an extension

For extension code, a TypeScript service generates an `<Entity>ScopedRepository` for each entity with `scopeBy`. `GuardsModule` exports it:

```ts
// src/extensions/reports/reports.service.ts
import { Injectable } from '@nestjs/common';
import { ProjectScopedRepository } from '../../autogen/guards';
import { ReportsPolicy } from './reports-policy';

@Injectable()
export class ReportsService {
  constructor(
    private readonly projects: ProjectScopedRepository,
    private readonly policy: ReportsPolicy,
  ) {}

  openProjects() {
    // Only the projects of the tenant that made the current request.
    return this.projects.find({ where: { status: 'open' } });
  }

  renameProject(id: number, title: string) {
    return this.projects.update({ id }, { title });
  }

  async projectsForAudit() {
    await this.policy.requireGlobalReportAccess();
    return this.projects.unscoped().find();
  }
}
```

- `find`, `findOne` and `count` take the TypeORM options and add the tenant scope. A `cache` with an `id` is refused with 400, because TypeORM would share the cached rows between tenants.
- `save` fills direct tenant fields from the caller. It refuses rows outside the caller's scope. Use foreign keys to link related rows in a scoped write.
- `update` and `delete` apply the caller's scope to the rows they can change. A scoped update cannot change keys or tenant fields. Append-only entities refuse both operations.
- An operation outside a request or without a tenant gets 403. This also applies on a `@Public()` or `@SkipScopeCheck()` route. Service callers and `scopeOptions.bypassRoles` can access every tenant.
- The filter applies to the root entity only. Rows loaded through `relations` get no tenant filter.
- `unscoped()` returns the TypeORM repository, with every tenant's rows and writes. Check the caller's permission before you call it, as the audit example does.
- A service with `"guards": false` must import `GuardsModule` itself.

## Custom routes and extension queries in Python

Use the helpers in `app/autogen/auth.py` to apply the generated service's `scopeBy` rules to a custom route or query. Both helpers use the same scope tables as the generated routes.

- Use `scoped("<Entity>")` as a FastAPI dependency. It requires credentials on any router. It returns 403 if the caller has no tenant or the named row is outside its scope. The default path parameter is `id`. Set `id_param` to use another name.
- Use `ScopedQuery(db, auth, "<Entity>")` for extension queries. Its read methods apply the tenant filter. `add(data)` sets direct tenant fields from the caller. `update(id, data)` and `delete(id)` apply the tenant filter to the write.
- A write checks referenced rows and locks them until the transaction ends. Call `await q.db.commit()` before the route returns. A write accepts mapped columns only. An update cannot change the primary key. An append-only entity refuses updates and deletes.
- Service callers and roles in `scopeOptions.bypassRoles` skip the tenant filter. Call `.unscoped()` for trusted reads across tenants. Check the caller's permission before use in a route.

```python
from fastapi import APIRouter, Depends

from app.autogen.auth import ScopedQuery, scoped

router = APIRouter(prefix="/api/custom")


@router.get("/projects/{id}")
async def read_project(id: int, q: ScopedQuery = Depends(scoped("Project"))):
    # 403 before this runs when the row is not in the caller's tenant.
    return await q.get(id)


@router.post("/projects/{id}/archive")
async def archive(id: int, q: ScopedQuery = Depends(scoped("Project"))):
    item = await q.update(id, {"status": "archived"})
    await q.db.commit()
    return item


@router.get("/projects")
async def open_projects(q: ScopedQuery = Depends(scoped("Project"))):
    from app.autogen.models import Project

    return await q.all(Project.status == "open")
```

Include the router in `app/main.py` before `autogen_router`.

For a row outside the caller's tenant, `scoped()` returns 403. `ScopedQuery.get` and `update` return `None`. `ScopedQuery.delete` returns `False`. A custom handler can return 404 for these results.

Set permissions on the custom route separately. Use `require_permission` when the route path starts with the generated entity path, such as `/api/projects/{id}/archive`. Otherwise, apply the route's own permission check.

An unknown or unscoped entity causes `scoped()` to fail during import. For a composite key, use `ScopedQuery` with a dictionary of the key fields.

Run `node scripts/auth-smoke.mjs python custom-scope` to check the generated service and custom routes over HTTP.

## Query syntax

The default test service uses PostgREST only in all three languages. PostgREST-only routes return 400 for nestjsx parameters and the `X-Crud-Dialect: nestjsx` header. Existing TypeScript projects can set `query.dialects` in `.apsorc` to accept nestjsx during migration.

Every case that tests access sends PostgREST queries only. The suite checks that each nestjsx parameter returns 400 in every language. It also checks that the total in `Content-Range` under a tenant-scoped caller covers that caller's rows only, for a plain list, a count-only request and a filter that names another tenant.

MCP list tools go through the same routes. The suite checks that a list tool refuses each embed REST refuses, with the same message: 403 for a relation the caller may not load, and 400 for a name that is no embeddable relation, with the list of embeddable relations.

Use PostgREST to add an access case.

## Go custom routes and scoped repositories

Register a custom Gin route on the API group after `routes.RegisterAllRoutes`.
That group authenticates the caller. Pass `handlers.Scoped` the entity name.
Use the generated repository for the queries in the handler.

```go
// In cmd/main.go or an extension package.
projects := services.NewProjectScopedRepository(db)
api.GET("/reports/projects/:projectId",
    handlers.Scoped(db, "Project", map[string]string{"projectId": "id"}),
    func(c *gin.Context) {
        project, err := projects.FindOne(c.Request.Context(),
            map[string]string{"id": c.Param("projectId")})
        if errors.Is(err, services.ErrForbidden) {
            c.Status(http.StatusForbidden)
            return
        }
        if errors.Is(err, gorm.ErrRecordNotFound) {
            c.Status(http.StatusNotFound)
            return
        }
        if err != nil {
            c.Status(http.StatusInternalServerError)
            return
        }
        c.JSON(http.StatusOK, project)
    },
)
```

- Pass `nil` for the key map on a list route or when path parameter names match the entity key columns. For a composite key, use every key column.
- `Scoped` checks the entity permission for the HTTP method and the tenant of the named row. It returns 403 when a keyed route omits a key column or the row falls outside the scope.
- `Find` and `Count` take maps of column names to equality values. `FindOne`, `Update` and `Delete` take maps with the complete primary key.
- `Create` assigns direct tenant fields. Writes use the generated service checks for tenant fields and references. Append-only repositories expose `Create` and reads.
- A caller without the required tenant or permission receives `services.ErrForbidden`. Bypass roles skip the tenant filter. Service callers keep their current access.
- `Unscoped(ctx)` returns a GORM query with tenant filters and permission checks disabled. Check the caller's permission separately before this call.

## MCP addresses

An entity with `mcp` in `.apsorc` is served as MCP tools. A TypeScript service has one address per audience (R29, [apsoai/cli#232](https://github.com/apsoai/cli/issues/232)). `B` is the service's public base URL.

| | External, `B/mcp` | Internal, `B/mcp/internal` |
|---|---|---|
| For | The app's end users | The owner's team, agents and scripts |
| Credential | `Authorization: Bearer <token>` from a sign-in provider in the `auth` block | The service's API key in `x-api-key`, or the platform gateway's `x-apso-service-token` |
| Caller | The signed-in user, under scope and permission rules | A service caller: every tool, no tenant scope, no role check |
| Exists when | `.apsorc` has an `auth` block | Always for configured tools |

- `/mcp` never makes a caller a service caller. A key or a service token sent there is not checked, and it is not passed on to the route a tool calls.
- `/mcp/internal` uses the key source the REST routes use (R14). The `Authorization` header is not a credential there.
- The gateway's service token names an API key (`sub` is `apikey:<key id>`) or a member of the Apso workspace who signed in to the internal address (`sub` is `user:<Apso user id>`). Both are service callers, on the REST routes too. The request log's caller is `{ type: 'service', keyId }` or `{ type: 'service', userId }`.
- A refused request gets 401. On `/mcp` the 401 carries `WWW-Authenticate: Bearer resource_metadata="B/.well-known/oauth-protected-resource/mcp"`, and that document (also served at `B/.well-known/oauth-protected-resource`) names the sign-in provider.
- On `/mcp/internal` the 401 carries a challenge only when `APSO_INTERNAL_AUTH_ISSUER` is set, which the Apso platform does. Then `B/.well-known/oauth-protected-resource/mcp/internal` names that issuer. Without the variable the document is not served.
- `MCP_RESOURCE_URL` is the public URL of `/mcp`. The internal address is that value plus `/internal`. With it unset both are built from the request's host.
- A token issued for `/mcp` (its `aud` is `MCP_RESOURCE_URL`) is an agent's token (R31, R32, [apsoai/cli#285](https://github.com/apsoai/cli/issues/285)). In a TypeScript service it reaches only the routes marked `@McpTool`: the operations `mcp` opts in, and hand-written routes marked themselves. Any other route answers 403 `This route is not an MCP tool`, and the role and tenant checks still run on a tool route. A request `@apso/mcp` dispatches for a tool is held to the same rule. API keys, service tokens and tokens for the service's own audience are not limited. An existing service gets the limit after `apso generate` and a redeploy.

The generated guard holds both checks (`authenticate` and `authenticateInternal` in `guards/key.guard.ts`) and hands them to `@apso/mcp`, which serves the two addresses.

### OAuth scopes for TypeScript agents

Select one sign-in provider for each service. Define the operation scopes at that provider. Set `"scopes": true` in the `auth` block. Run `apso generate`. The default is off.

The guard checks the user's permission first. It then requires the operation name, such as `invoice:read`, in the token's space-separated `scope` claim. The scope can only limit the user's access. Each hand-written tool needs a permission from `@Permission` or a matching schema operation. A [storage tool](#storage-tools-in-typescript) has no user permission check: a [bucket policy](#storage-policies) must permit the operation, and the token needs the storage scopes of the tool. A missing scope returns HTTP 403 with `insufficient_scope` and the scope name. A call through `/mcp` returns the same information as a tool error (R34).

The external MCP metadata and its 401 challenge list the scope names of the operations that `mcp` opts in, and the five storage scope names when the service has [storage tools](#storage-tools-in-typescript). They omit `offline_access` (R35). A provider that omits the MCP audience from its tokens applies this limit only to tool calls through `/mcp`.

Python and Go services serve the same two addresses with the same rules, in their own MCP module.

## Storage policies

TypeScript, Python and Go enforce rules R36 to R38.

A bucket with no policy refuses each file tool call from an application user. An absent or empty `policies` list refuses `upload_file`, `list_files`, `download_file` and `delete_file` from an application user. A call refused because no policy permits the operation sends no request to the platform storage API. One exception applies: for `download_file` and `delete_file` with a `folder` policy, Go and Python first send a GET request for the object metadata to read the file name, because those tools receive an object ID. TypeScript receives the file name directly and sends no request on refusal.

The service always sends tenant `default`. It never sends the tenant or organization claim of the user in the storage path or application token, and a token with no tenant claim works.

Each policy in `storage.buckets[].policies` permits only `operations` (one or more of `upload`, `list`, `download` and `remove`) and `condition`. Multiple policies combine with OR, so one policy that permits the call is sufficient.

### Policy pattern: `signed-in`

The `signed-in` condition accepts no other field. It permits the listed operations to any user with a verified token:

```json
{
  "version": 2,
  "rootFolder": "src",
  "language": "typescript",
  "entities": [
    {
      "name": "Invoice",
      "created_at": true,
      "updated_at": true,
      "fields": [
        {
          "name": "title",
          "type": "text"
        }
      ]
    }
  ],
  "relationships": [],
  "storage": {
    "buckets": [
      {
        "name": "invoices",
        "public": false,
        "versioning": true,
        "policies": [
          {
            "operations": ["upload", "list", "download", "remove"],
            "condition": {
              "type": "signed-in"
            }
          }
        ]
      }
    ]
  }
}
```

**Caution:** Users of different organizations share the same buckets under tenant `default`. A `signed-in` policy permits read, write and delete across organizations. Use a `folder` policy to separate files by user or organization.

### Policy pattern: `folder` with claim `sub`

To isolate files per user, match the first folder segment to the `sub` claim:

```json
{
  "version": 2,
  "rootFolder": "src",
  "language": "typescript",
  "entities": [
    {
      "name": "Invoice",
      "created_at": true,
      "updated_at": true,
      "fields": [
        {
          "name": "title",
          "type": "text"
        }
      ]
    }
  ],
  "relationships": [],
  "storage": {
    "buckets": [
      {
        "name": "invoices",
        "public": false,
        "versioning": true,
        "policies": [
          {
            "operations": ["upload", "list", "download", "remove"],
            "condition": {
              "type": "folder",
              "claim": "sub"
            }
          }
        ]
      }
    ]
  }
}
```

### Policy pattern: `folder` with claim `org_id`

To isolate files per organization, match the first folder segment to the `org_id` claim:

```json
{
  "version": 2,
  "rootFolder": "src",
  "language": "typescript",
  "entities": [
    {
      "name": "Invoice",
      "created_at": true,
      "updated_at": true,
      "fields": [
        {
          "name": "title",
          "type": "text"
        }
      ]
    }
  ],
  "relationships": [],
  "storage": {
    "buckets": [
      {
        "name": "invoices",
        "public": false,
        "versioning": true,
        "policies": [
          {
            "operations": ["upload", "list", "download", "remove"],
            "condition": {
              "type": "folder",
              "claim": "org_id"
            }
          }
        ]
      }
    ]
  }
}
```

The claim name in a `folder` policy, such as `org_id`, must match the claim that your sign-in issuer puts in the verified token. Not every issuer sends `org_id` by default.

### Folder matching and `list_files`

Under rule R38, a `folder` policy compares the first folder segment of the file name (before the first `/`) with the claim value:

- A file name without a `/` or with an empty first folder or a `.` or `..` segment is refused.
- A claim value is refused if it is absent, is not a string, is empty, is `.` or `..`, or contains `/` or `\`.
- In TypeScript, a claim value is also refused if it contains `%`, a control character or a lone surrogate. Go and Python refuse `%` and control characters in file names.
- If a `signed-in` policy permits `list`, all three languages return all files of the bucket.
- If multiple `folder` policies permit `list`, Go and Python `list_files` return files from all permitted folders, and TypeScript `list_files` uses only the first `folder` policy with a valid claim.
- For multiple TypeScript `folder` policies that permit `list`, `apso schema validate` and `apso generate` print a warning that contains `list_files uses the first folder policy with a valid claim`.

### Bypasses, operator links and absent uploader tracking

- Hand-written code that uses the storage API or SDK with `APSO_STORAGE_SIGNING_KEY` skips the policies.
- `create_file_link` is an operator tool. It requires `X-Apso-Operator-Token` (`x-apso-operator-token`) next to the user token, skips the policies (works on a bucket with no policy), uses tenant `default` and returns a link that skips checks until it expires.
- The platform records no uploader, so there is no `owner` policy condition. `apso schema validate --local` rejects `"type": "owner"`.

## Storage tools in Python

A Python service serves file tools at `/mcp` when `.apsorc` has an `auth` block and one or more entries in `storage.buckets`. `apso generate` writes them to `app/autogen/storage.py`. With buckets and no `auth` block it writes no file tools and says so.

| Tool | Result |
|---|---|
| `upload_file` | Stores a file of up to 1 MiB. Use the same `attemptId` only to retry the same upload. |
| `list_files` | Lists the files, with the `id` and `versionId` that the other tools need. |
| `download_file` | Returns one version of a file of up to 1 MiB, as Base64. |
| `delete_file` | Deletes one version. The value `all` is refused. |
| `create_file_link` | Creates a temporary link to one version. For platform operators only. |

- These tools are not routes. The service verifies the user with your sign-in provider and sends each call to the Apso storage API with its own token. The service always sends tenant `default`. A caller cannot name a tenant, a service or a bucket ID.
- A caller on `/mcp/internal` is a service caller rather than a signed-in user, so the storage tools are not listed there and cannot be called there.
- A token with no tenant claim works. A bucket policy must permit each file tool call. See [Storage policies](#storage-policies).
- An entity tool or a hand-written tool cannot have the name of a storage tool. `apso generate` refuses the entity. The service does not start with the hand-written tool.

### What the platform must supply

The platform supplies two variables. The service reads them when it starts, so a new value needs a restart.

- `APSO_STORAGE_CONFIG` binds the service to its buckets. The platform writes it, and the service owner must not change it. It contains no credential.

  ```json
  {"apiUrl":"https://api.apso.dev","workspaceId":"1","serviceId":"2","environment":"staging","buckets":{"invoices":"<bucket UUID>"}}
  ```

- `APSO_STORAGE_SIGNING_KEY` is the P-256 private key of the service environment, in PKCS#8 PEM format. For each file request the service signs an ES256 token that expires after 60 seconds. It does not send the sign-in token of the user to the platform, so any sign-in provider is sufficient.
- The platform holds the storage grants. The grants (`upload`, `download`, `list` and `remove`) belong to the service environment, not to one user.
- The platform creates buckets for tenant `default`, and the service always sends tenant `default`.

If a variable is absent or not valid, the service operates with no storage tools. One log line at the start names the variable and does not show its value.

### File links

`create_file_link` needs a platform session of a workspace Owner or Admin. The MCP client sends that session token in the `x-apso-operator-token` header on each request, next to the user's own token. The service asks the platform on each tool list, and lists the tool only when the platform permits the operator. The platform checks the operator again when it creates the link. The service does not store the token, log it or send it to a route. The platform refuses this check for a service environment with two or more tenants, so the tool is not listed there.

## Storage tools in Go

A Go service serves file tools at `/mcp` when `.apsorc` has an `auth` block and one or more entries in `storage.buckets` ([apsoai/cli#471](https://github.com/apsoai/cli/issues/471)). `apso generate` writes them to `autogen/routes/storage.go`. With buckets and no `auth` block it writes no file tools and prints a warning.

- These tools are not routes. The service sends each call to the Apso storage API. The platform checks the service, the tenant and the storage grant again for each request.
- The service always sends tenant `default`. A caller cannot name a tenant, a workspace, a service, an environment or a bucket ID.
- A token with no tenant claim works. A bucket policy must permit each file tool call. See [Storage policies](#storage-policies).
- A caller at `/mcp/internal` is a service caller rather than a signed-in user, so that address has no storage tool.
- An entity tool or a tool from `RegisterMCPTool` cannot have the name of a storage tool. `apso generate` refuses the entity. The service does not start with the hand-written tool.

### Storage configuration

The platform supplies two variables. The service reads them when it starts, so a new value needs a restart.

- `APSO_STORAGE_CONFIG` is JSON with no credential. `apiUrl` must use HTTPS. HTTP is permitted only for `localhost`, `127.0.0.1` and `[::1]`. The service uses only the buckets that `.apsorc` also declares.

  ```json
  {"apiUrl":"https://api.apso.dev","workspaceId":"1","serviceId":"2","environment":"staging","buckets":{"invoices":"<bucket UUID>"}}
  ```

- `APSO_STORAGE_SIGNING_KEY` is the P-256 private key of the service environment, in PKCS#8 PEM format. For each tool call the service signs a token that expires after 60 seconds. It does not send the sign-in token of the user to the platform.

If a variable is absent or not valid, the service operates with no storage tools. One log line at the start names the variable and does not show its value.

The platform writes the buckets of tenant `default` in `APSO_STORAGE_CONFIG`, and the service always sends tenant `default`.

### File links

`create_file_link` needs a platform session that can create links. The MCP client sends that session in the `x-apso-operator-token` header on each request, together with the token of the user. The service sends the session only to the platform. It does not store it, log it or give it to a route.

For each `/mcp` request with this header, the service asks the platform if the operator is permitted. The limit for the answer is 5 seconds. The service keeps no answer, so each such request has this delay. A request without the header has no added delay. If the platform does not permit the operator, the tool is not listed and the file tools stay available. The platform checks the operator again when it creates the link.

## Storage tools in TypeScript

A TypeScript service serves file tools when `.apsorc` has an `auth` block and exactly one entry in `storage.buckets` ([apsoai/cli#469](https://github.com/apsoai/cli/issues/469)). No entity needs `mcp`. `@apso/mcp` 0.8.0 supplies the tools. `apso generate` writes `src/autogen/guards/storage.ts`, which binds the tools to the caller and to the bucket. With no `auth` block, or with more than one bucket, it writes no storage tools and prints a warning. The rules are the same for a GraphQL service.

| Tool | Address | OAuth scope, only with `"scopes": true` |
|---|---|---|
| `upload_file` | `/mcp` | `storage:upload` and `storage:write` |
| `download_file` | `/mcp` | `storage:download` |
| `list_files` | `/mcp` | `storage:list` |
| `delete_file` | `/mcp` | `storage:remove` |
| `create_file_link` | `/mcp` | `storage:download`. The request also needs an [operator session](#file-links-in-typescript). |

- These tools are not routes. The service sends each call to the Apso storage API with an application token that expires after 60 seconds.
- The service always sends tenant `default`. A token with no tenant claim works.
- The access rule is the same in TypeScript, Python and Go: a signed-in user needs no storage permission, and a [bucket policy](#storage-policies) must permit the operation ([apsoai/cli#501](https://github.com/apsoai/cli/issues/501)). The platform checks the storage grant of the service for each request. A `storage:` name in the `permissions` claim or in a `RolePermission` row has no effect.
- Users of different organizations share the same buckets under tenant `default`. If a bucket policy permits `remove` for `signed-in`, each signed-in user can permanently delete all files of that bucket.
- With `"scopes": true` in the `auth` block, the token also needs the scopes of the tool in its space-separated `scope` claim. The sign-in metadata then lists the five names. Python and Go do not support this setting.
- `/mcp/internal` lists the four file tools, but each call to them there gets status 403. An API key alone cannot read, list, change or delete a file.
- `upload_file` and `download_file` have a limit of 1 MiB for each file. A larger file gets status 413.
- `delete_file` without `version` deletes the complete file with all its versions.
- An entity tool or a hand-written tool cannot have the name of a storage tool. `apso generate` refuses the entity. The service does not start with the hand-written tool.
- With `"guards": false` in `.apsorc`, your application must import `GuardsModule`. Without it, the service has no storage tool.

The two variables are the same as in Go. Refer to [Storage configuration](#storage-configuration). TypeScript uses only the bucket that `.apsorc` declares, and each bucket ID and other ID must have 1 to 128 letters, digits, `_` or `-`. `apiUrl` must be an origin without a path. The platform writes the bucket of tenant `default`, and the service always sends tenant `default`.

### File links in TypeScript

`create_file_link` is on `/mcp` only ([apsoai/cli#500](https://github.com/apsoai/cli/issues/500)). The MCP client sends two headers:

- `Authorization: Bearer <user token>` identifies the user. The user needs no storage permission. With `"scopes": true`, the token needs the scope `storage:download`, because a link gives the file bytes.
- `X-Apso-Operator-Token: <platform session>` has the platform session of an operator who can create links. Do not add `Bearer`. A value with a space or a comma has the same result as no header.

These rules apply:

- The link uses tenant `default`. The policies do not apply to `create_file_link`, and the link skips checks until it expires.
- The tool list shows the tool only when the request has the header. A call without the header gets status 401.
- The service does not ask the platform before it lists the tool, which is different from Go. The platform checks the operator session for each link. If it refuses, the result is an error with no link.
- `@apso/mcp` removes the header from each request to `/mcp` and `/mcp/internal` before the token check and before a route runs. The service sends the session only to the platform. It does not store it or log it.
- Middleware that you register before `mountMcp` can read the header. It must not log it. `@apso/logging` does not read it.
- A caller at `/mcp/internal` cannot create a link, with or without an operator session.

The `storage-mcp` Jest tests start a generated service and examine these rules. `break-each-rule.mjs` removes each storage policy check with the leg `storage-policies`. It does not examine the other storage branches of the guards.

## Agent roles per operation

In TypeScript, use an operation map on an entity to limit which roles can use each tool (R33).

```json
{
  "name": "Invoice",
  "permissions": { "delete": ["owner", "admin"] },
  "mcp": { "read": true, "create": true, "delete": ["owner"] }
}
```

Here any role can use the read and create tools, subject to ordinary permissions and tenant scope. Update is omitted, so it has no tool. Owners and admins can delete in the app. Only an owner's agent can delete by default. An agent outside the list gets a plain 403. R31 identifies agent requests, including direct API calls with an MCP audience. When a provider issues only the ordinary service audience, the agent limit applies through MCP dispatch.

A row in the configured grants entity (default `RolePermission`) with `role: "admin"` and `permission: "agent:invoice:delete"` can permit admin agents to delete. The row must match the caller's tenant and all other direct scope fields on the grants entity. An empty list requires such a grant. Agent grants require direct scope fields. The user must still have ordinary delete access.

Both `apso generate` and `apso schema validate` require a JWT sign-in provider for any role list (R27). Python and Go support is pending. Without sign-in, use `"mcp": true` for every available operation, `"mcp": ["read", "create"]` for selected operations, or a map with only `true` values. These tools remain available to service callers at `/mcp/internal`.

## Running it

```bash
npm run build
export AUTH_SMOKE_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432

node scripts/auth-smoke.mjs typescript
PYTHON=python3.12 node scripts/auth-smoke.mjs python
node scripts/auth-smoke.mjs go
```

To test library builds that are not on npm yet, point `APSO_CRUD_TARBALL`, `APSO_CRUD_CORE_TARBALL`, `APSO_CRUD_REQUEST_TARBALL`, `APSO_CRUD_TYPEORM_TARBALL`, `APSO_POSTGREST_REQUEST_TARBALL`, `APSO_MCP_TARBALL` and `APSO_LOGGING_TARBALL` at `npm pack` output. Each one set replaces that package in the generated TypeScript service.

Add leg names to run part of it: `node scripts/auth-smoke.mjs go generate jwt`. Each leg starts from the template settings and its own schema.

To check the storage tools of a generated service, run `node scripts/auth-smoke.mjs go storage-lifecycle`. The leg also accepts `typescript` and `python`. It uses a local stub of the platform storage API (`src/lib/access/storage-stub.ts`), so it needs no platform account. The leg `storage-policies` is for TypeScript, Python and Go. It examines the storage policies (R36 to R38). For Go, `test/scripts/go-storage-e2e.test.ts` runs it. `test/scripts/storage-lifecycle-e2e.test.ts` runs `storage-lifecycle` for the three languages.

## Break each rule

A rule is only covered if removing its protection turns a case for that rule red. `scripts/break-each-rule.mjs` generates the service, removes one protection at a time from the generated code (the list is `scripts/access-mutations.mjs`), runs the suite, and fails if any removal goes unnoticed.

```bash
node scripts/break-each-rule.mjs typescript
```

It builds the service once per removal, so it takes several minutes. It runs in CI when the guards or the suite change, weekly, and on demand. Run it before a change to `src/lib/templates/guards`, the Python or Go auth and service templates, or the suite is merged to `main`, because a merge to `main` publishes a release.

A removal edits generated files in the temp project only. Generated services have no switch that turns a protection off.

## Adding a rule or a case

1. Add or correct the rule in `rules.json`.
2. Add cases. A case that depends only on the schema goes in `cases.ts`, so `apso test access` runs it on every owner's project. A case that needs a particular schema or a service restart goes in `auth-smoke.mjs`.
3. Add a removal to `access-mutations.mjs`, or a reason in `NOT_BREAKABLE`.
4. If a language cannot enforce the rule, make `apso generate` refuse the feature for it, set the status to `refused`, and add a case that shows the refusal.

## `apso test access`

Runs the schema-driven cases on a project's own `.apsorc`: its entities, its `scopeBy`, its permissions and its MCP tools. It starts the service the way `apso test smoke` does, signs test tokens with a local issuer using the claim names from the project's `auth` block, and points the service at that issuer through `AUTH_JWT_ISSUER` and `AUTH_JWKS_URI` for the run. It creates one row of each entity for two test tenants and deletes them afterwards.

It prints pass or fail per rule and exits 1 on any failure, so it can gate a deploy. In local mode, rules only the hosted platform provides (R15 to R20) are listed as not applicable, with what the platform adds.

### Deployed mode (`--url`)

Pass `--url <service-url>` to run the suite against a service that the platform deployed, without a local service build or start:

```bash
APSO_ACCESS_API_KEY=... \
APSO_ACCESS_OTHER_SERVICE_API_KEY=... \
  apso test access --url https://staging.example.com --json
```

Required environment variables:

- `APSO_ACCESS_API_KEY`: a valid API key for the target service.
- `APSO_ACCESS_OTHER_SERVICE_API_KEY`: a valid API key for a second service on the same platform.

Optional environment variables and flags:

- `APSO_ACCESS_USER_TOKEN`: a valid user JWT bearer token for the target service (enables R14 and R18 user-token checks).
- `APSO_ACCESS_OTHER_SERVICE_TOKEN`: a signed `x-apso-service-token` issued for another service (adds a direct R16 check).
- `APSO_ACCESS_DIRECT_URL`: the direct origin URL that bypasses the gateway (adds an R20 check that raw `x-api-key` fails without a gateway token).
- `--schema <path>`: path to an `.apsorc` file when you run outside the service repository.
- `--route <path>` or `APSO_ACCESS_ROUTE`: protected GET route when no `.apsorc`, `--schema`, or OpenAPI document is present.

The CLI never prints any API key or token value. If a required environment variable is absent, the command fails with exit code 1 and names the missing variable. When `.apsorc` entities are present, the suite creates rows only for its two test tenants and deletes them at the end.

#### How R15 to R20 are proven

- **R15**: A request with `APSO_ACCESS_API_KEY` reaches the protected route with HTTP 200 and seeds rows for the two test tenants when a schema is loaded.
- **R16**: A request with `APSO_ACCESS_OTHER_SERVICE_API_KEY`, an optional `APSO_ACCESS_OTHER_SERVICE_TOKEN`, or an expired/wrong-service `x-apso-service-token` receives HTTP 401 or 403.
- **R17**: Forged `x-apso-service-token` headers (garbage value, token signed by an outside key, and `alg: "none"`) receive HTTP 401 or 403. A forged `x-apso-service-token` sent next to `APSO_ACCESS_API_KEY` receives HTTP 200 because the gateway overwrites the header.
- **R18**: A request with no `x-api-key` reaches `/health` (HTTP 200) and reaches the protected route for a service-generated HTTP 401 rather than a gateway HTTP 403. When `APSO_ACCESS_USER_TOKEN` is set, a request with no key and that token receives HTTP 200.
- **R19**: An `OPTIONS` CORS preflight with `Access-Control-Request-Headers: x-api-key` receives a non-2xx status or an `Access-Control-Allow-Headers` header that omits both `x-api-key` and `*`.
- **R20**: HTTP cannot directly inspect AWS IAM policies or database grants from a public URL. The suite proves R20 across two layers:
  1. **HTTP checks in deployed mode**: the protected route refuses unauthenticated calls with HTTP 401 (confirming deployed code has the generated guard), no platform key-table route (`/api_keys`, `/api-keys`, `/ApiKeys`, `/api/api_keys`, `/api/api-keys`) returns HTTP 2xx, no response echoes a secret key or token, and (when `APSO_ACCESS_DIRECT_URL` is set) the direct origin refuses raw `x-api-key` with HTTP 401.
  2. **Platform and local build-time checks**: `scripts/auth-smoke.mjs` verifies that `apso generate` writes `.apso/manifest.json` (`accessContract: 1`) and that platform-mode guards never read a key table; `apsoai/build-engine` rejects deploys without the guard marker; `apsoai/platform-infra` keeps the key table outside every service's IAM role and database.

Limits:

- Sign-in providers that keep sessions in the database (`better-auth`, `custom-db-session`) cannot be signed in to locally. Only the API key rules run.
- Entities scoped by the caller's user id or email are skipped.
- Python and Go services run on the database in `DATABASE_URL` and need its tables to exist.

## PostgREST read conformance

Run `npm run build`, then `node scripts/postgrest-smoke.mjs typescript`
(or `python` or `go`). Set `AUTH_SMOKE_DATABASE_URL` to a local Postgres
server whose user can create databases. The runner needs psql, Node.js,
and Go or Python 3.11+ for the respective language. It uses the same template
fetch conventions and APSO_*_TARBALL overrides as auth-smoke.mjs.

This separate CI job uses one shared read registry and a global fixture with no
tenant data. It creates and drops an isolated database, seeds all relationships,
and checks exact rows, projected keys, array order and count headers. Nested
collection order is canonicalized because embedded arrays have no ordering
contract. It does not add entries to the access rule coverage table.

`scripts/postgrest-gaps.json` records measured failures per language with a
case ID and reason. An unlisted failure, passing gap, missing result, duplicate
case ID or unknown gap ID fails the run. Generation, startup and seed failures
always fail independently of gap lists. Remove a gap after fixing it.
Related Go follow-ups are #303 (filters and counts) and #304 (projections and embeds).
