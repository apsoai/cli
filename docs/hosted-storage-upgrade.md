# Add hosted storage tools to an existing service

Use this guide if you have a deployed service without hosted storage tools. After the upgrade, signed-in users of your app can upload, list, download and delete files through the MCP endpoint of the service.

## Required versions

| Language | Minimum @apso/cli | Minimum shared package |
| --- | --- | --- |
| TypeScript | 2.3.0 | `@apso/mcp` 0.8.0 |
| Python | 2.3.0 | No shared Apso package. `apso generate` adds the public library `mcp>=2.3,<3`. |
| Go | 2.3.0 | No shared Apso package. `apso generate` requires `github.com/modelcontextprotocol/go-sdk` at `v1.9.1` or later in `go.mod`. |

`@apso/cli` `2.3.0` is the release that enforces storage policy rules R36 to R38. The hosted storage tools are not available while a cell says `Not released`.

If you installed the CLI with npm, update it with this command:

```bash
npm install -g @apso/cli@latest
```

If you installed the CLI with Homebrew, update it with this command:

```bash
brew upgrade apso
```

Show the installed version:

```bash
apso --version
```

Compare the result with the table. Continue only if your version is equal to or later than the minimum version.

## Before you start

- The service needs an `auth` block with a sign-in provider in `.apsorc`. Without it, the CLI generates no storage tools. An API key alone is not sufficient.
- A TypeScript service needs exactly one bucket in `storage.buckets`. See [Storage tools in TypeScript](access-rules.md#storage-tools-in-typescript).
- The token of each user needs the claims in [Token claims](#token-claims).
- A workspace Owner or Admin with deploy access must do the bucket and deploy steps.
- Storage must be on in the dashboard for staging and for production. If Storage is off, a staging deploy that declares a private bucket fails.

## Token claims

The service verifies the token of the user and always sends tenant `default`. The platform then checks the storage grant of the service. The user needs no storage permission.

| Tool | `storage:` permission | Scopes when `auth.scopes` is `true` (TypeScript) |
| --- | --- | --- |
| `upload_file` | None in TypeScript, Python or Go | `storage:upload` and `storage:write` |
| `list_files` | None in TypeScript, Python or Go | `storage:list` |
| `download_file` | None in TypeScript, Python or Go | `storage:download` |
| `delete_file` | None in TypeScript, Python or Go | `storage:remove` |

- TypeScript, Python and Go need no tenant claim for storage tools.
- The service always sends tenant `default`.
- A `storage:` name in the `permissions` claim has no effect. It does not give access, and its absence does not remove access.
- `auth.scopes` is off by default, and only TypeScript supports it. The scopes must be in the space-separated `scope` claim of the token. When `auth.scopes` is `true`, a call needs both a matching bucket policy and the tool scopes. Python and Go do not support `auth.scopes`; use bucket `policies` instead.

**Caution:** If a bucket policy permits `remove` for `signed-in`, each signed-in user can permanently delete all files of that bucket. Use a `folder` policy to separate files by user or organization. In a TypeScript service, you can also set `auth.scopes` to `true` to limit what each token can do (both the bucket policy and the tool scope must pass).

## Add the storage declaration

Add the `storage` property to your existing `.apsorc`. Keep the other properties.

```json
{
  "storage": {
    "buckets": [
      { "name": "invoices", "public": false }
    ]
  }
}
```

This guide uses the bucket name `invoices`. If you use a different name, change it in each command.

## Add policies to existing buckets

A bucket with no policy refuses each file tool call from an application user.

**Caution:** Add `policies` to each bucket before you run `apso generate` and deploy with `@apso/cli` 2.3.0. Without `policies`, every file tool call from an application user fails in production.

See [Storage policies](access-rules.md#storage-policies) for the policy format and examples.

```json
{
  "storage": {
    "buckets": [
      {
        "name": "invoices",
        "public": false,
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

Do these steps in this order:

1. Validate the schema:

   ```bash
   apso schema validate --local
   ```

2. Generate the code:

   ```bash
   apso generate
   ```

3. Push the schema:

   ```bash
   apso schema push
   ```

4. Deploy to staging:

   ```bash
   apso deploy --env staging
   ```

5. Deploy to production:

   ```bash
   apso deploy --env production
   ```

If the bucket does not exist yet, create it before the deploy as shown in [Redeploy the service](#redeploy-the-service).

## Regenerate the service

1. Validate the schema:

   ```bash
   apso schema validate --local
   ```

2. Generate the code:

   ```bash
   apso generate
   ```

3. In a new TypeScript project with no `.apso/autogen.lock`, `apso generate` can exit with code 2. If the message says `There is no .apso/autogen.lock`, commit the project. After that commit, run this command:

   ```bash
   apso generate --adopt
   ```

   **Caution:** `--adopt` writes over generated files that differ. Do not use it for a different message.

4. Install the dependencies of the service:
   - For TypeScript, run `npm install`.
   - For Go, run `go mod tidy`.
   - For Python, install the project again in its virtual environment.
5. Examine the changes.
6. Commit the changes.

## Redeploy the service

A service reads its bucket configuration only when it starts. Thus, the bucket must exist before the deploy.

1. Create the staging bucket. The command succeeds if the private bucket exists.

   ```bash
   apso storage create invoices --env staging
   ```

2. Push the schema. A staging deploy reads the bucket declarations from the stored schema.

   ```bash
   apso schema push
   ```

3. Deploy to staging:

   ```bash
   apso deploy --env staging
   ```

4. Do the procedure in [Verify the storage tools](#verify-the-storage-tools) on staging.
5. Create the production bucket. A production deploy creates no bucket.

   ```bash
   apso storage create invoices --env production
   ```

6. Deploy to production:

   ```bash
   apso deploy --env production
   ```

`apso deploy` uploads the local code to the connected repository. A separate `git push` is not necessary.

## Verify the storage tools

You must be a signed-in user of the app. The bucket must have a policy that permits `upload`, `list`, `download` and `remove`. The service always sends tenant `default`. An API key at `/mcp/internal` cannot use the four tools.

`apso deploy` prints the endpoint of the service. The argument names are different between languages. The input schema in the tool list gives the correct names. The TypeScript tools take no `bucket` argument. If you use `scripts/storage-validate.mjs` of the CLI repository, do not set `APSO_STORAGE_VALIDATE_BUCKET` for a TypeScript service.

1. Connect an MCP client to `<endpoint>/mcp`.
2. Sign in as a user of the app.
3. List the tools.
4. Make sure that `upload_file`, `list_files`, `download_file` and `delete_file` are in the list.
5. Call `upload_file` with a small test file.
6. Record the version ID from the result.
7. Call `list_files`.
8. Find the test file in the result.
9. Call `download_file` for the test file.
10. Compare the downloaded bytes with the uploaded bytes.
11. Call `delete_file` with the recorded version ID. This call deletes only the uploaded version.

If the four tools are absent, do these steps:

1. Examine the `auth` block in `.apsorc`.
2. Make sure that the bucket name in `.apsorc` is the same as the name of the created bucket.
3. Make sure that Storage is on in the dashboard for that environment.
4. Deploy the service again.

`create_file_link` is not one of the four tools. It is on `/mcp`, and the list shows it only when the request has the `X-Apso-Operator-Token` header. Its absence without that header is not a failure.

## Existing files

Files that you uploaded before the redeployment stay available. The platform keeps the files outside the service, and a deploy does not change or delete a bucket. Files in tenant `default` stay stored, and files stored under other tenants are not accessed by the tools. Under a `folder` policy, existing files without a matching first folder prefix are refused until you move them or add a policy that permits them.

To see the files in a bucket, run this command:

```bash
apso storage files invoices --env staging
```

## Services without storage

A service without a `storage` declaration does not change. The storage release adds no storage file, tool or bucket to such a service.
