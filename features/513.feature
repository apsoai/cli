@issue-513
Feature: Document storage refusal by default and .apsorc policy patterns
  As a developer who uses hosted storage tools
  I want accurate documentation for storage policies and tenant default
  So that I configure access rules that TypeScript, Python and Go services enforce

  @api @smoke @positive
  Scenario: [513.1] Document one .apsorc example for each storage policy pattern in docs/access-rules.md
    When I read "docs/access-rules.md" in the CLI repo
    Then the "Storage policies" section has one complete JSON .apsorc example with condition type "signed-in"
    And the "Storage policies" section has one complete JSON .apsorc example with condition type "folder" and claim "sub"
    And the "Storage policies" section has one complete JSON .apsorc example with condition type "folder" and claim "org_id"
    And the "Storage policies" section states that the claim name in a "folder" policy must match the claim that the sign-in issuer puts in the verified token

  @api @critical @positive
  Scenario: [513.2] Validate each storage policy .apsorc example with localSchemaCheck, parseStorage and apsorc.schema.json
    When I test each JSON example from the "Storage policies" section of "docs/access-rules.md" for languages "typescript", "python" and "go"
    Then each example passes localSchemaCheck, parseStorage and apsorc.schema.json with no error
    When I merge the JSON block from the "Add policies to existing buckets" section of "docs/hosted-storage-upgrade.md" into the minimal .apsorc for languages "typescript", "python" and "go"
    Then each merged file passes localSchemaCheck, parseStorage and apsorc.schema.json with no error

  @api @critical @positive
  Scenario: [513.3] Document tenant default, caution, key bypass, links, absent uploader tracking and list_files behavior in docs/access-rules.md
    When I read "docs/access-rules.md" in the CLI repo
    Then the "Storage policies" section contains "TypeScript, Python and Go enforce rules R36 to R38."
    And the "Storage policies" section contains "The service always sends tenant `default`."
    And the "Storage policies" section has a Caution callout that users of different organizations share the same buckets and that a `signed-in` policy permits read, write and delete across organizations
    And the "Storage policies" section contains "Hand-written code that uses the storage API or SDK with `APSO_STORAGE_SIGNING_KEY` skips the policies."
    And the "Storage policies" section contains "`create_file_link` is an operator tool."
    And the "Storage policies" section states that "create_file_link" skips the policies, uses tenant "default" and returns a link that skips checks until it expires
    And the "Storage policies" section contains "The platform records no uploader, so there is no `owner` policy condition."
    And the "Storage policies" section states that Go and Python "list_files" return files from all permitted folders and TypeScript "list_files" uses only the first "folder" policy with a valid claim
    And the "Storage policies" section states that "apso schema validate" and "apso generate" print "list_files uses the first folder policy with a valid claim" for multiple TypeScript "folder" list policies

  @api @critical @positive
  Scenario: [513.4] Document refusal by default, tenant default, upgrade order and existing files in docs/hosted-storage-upgrade.md
    When I read "docs/hosted-storage-upgrade.md"
    Then the "Add policies to existing buckets" section contains "A bucket with no policy refuses each file tool call from an application user."
    And the "Add policies to existing buckets" section warns to add `policies` before running `apso generate` and deploying with `@apso/cli` 2.3.0
    And the "Add policies to existing buckets" section contains "apso schema validate --local", "apso generate", "apso schema push", "apso deploy --env staging" and "apso deploy --env production" in that order
    And the "Add policies to existing buckets" section links to "access-rules.md#storage-policies" and that heading exists in "docs/access-rules.md"
    And the "Token claims" section contains "TypeScript, Python and Go need no tenant claim for storage tools."
    And the "Token claims" section contains "The service always sends tenant `default`."
    And the "Verify the storage tools" section states that the bucket must have a policy that permits "upload", "list", "download" and "remove"
    And the "Existing files" section states that files in tenant "default" stay stored, files in other tenants are not accessed by the tools, and files without a matching first folder prefix are refused under a "folder" policy

  @api @critical @positive
  Scenario: [513.5] Update README.md for tenant default, Go policy enforcement, isolation caution and auth.scopes
    When I read "README.md" in the CLI repo
    Then the "File tools for a Python service" section contains "Each call sends tenant `default`." and states that a bucket with no policy refuses each call and that users of different organizations share the same buckets
    And the "File tools for a Go service" section contains "Each call sends tenant `default`." and states that a bucket with no policy refuses each call and that users of different organizations share the same buckets
    And the "File tools for a TypeScript service" section contains "Each call sends tenant `default`." and states that a bucket with no policy refuses each call and that users of different organizations share the same buckets
    And the "File tools for a TypeScript service" section states that with `"scopes": true` a call needs both a matching bucket policy and the tool scopes (`storage:upload` and `storage:write`, `storage:list`, `storage:download`, `storage:remove`)
    And the "File tools for a Python service" and "File tools for a Go service" sections state that Python and Go do not support `auth.scopes` and limit operations with bucket `policies`
    And the "Storage declarations" section contains "Generated TypeScript, Python and Go services enforce these policies on each file tool call from a signed-in user (rules R36 to R38 in `src/lib/access/rules.json`). A bucket with no policy refuses each call."

  @api @regression @negative
  Scenario: [513.6] Reject stale storage tenant and Go policy statements in the named sections
    When I read the named sections of "README.md", "docs/access-rules.md" and "docs/hosted-storage-upgrade.md"
    Then "README.md" section "File tools for a Python service" does not contain "Each call uses the tenant of the user."
    And "README.md" section "File tools for a Go service" does not contain "Each signed-in user of a tenant can use all files of that tenant."
    And "README.md" section "File tools for a TypeScript service" does not contain "Each signed-in user of a tenant can use and permanently delete all files of that tenant." or "The tenant comes from the token." or "a user of a different tenant gets status 404"
    And "README.md" section "Storage declarations" does not contain "Generated Go services do not enforce these policies yet"
    And "docs/access-rules.md" section "OAuth scopes for TypeScript agents" does not contain "the user needs a tenant"
    And "docs/access-rules.md" sections "Storage tools in Python", "Storage tools in Go" and "Storage tools in TypeScript" do not contain "The tenant comes from the verified token of the user.", "A user of a different tenant gets HTTP 404.", "The service always sends the tenant of the caller.", "a user of a different tenant gets status 404", "Each user of a tenant can use all files of that tenant", "The tenant of the link comes from the user token." or "No tenant in the auth context"
    And "docs/hosted-storage-upgrade.md" sections "Token claims" and "Verify the storage tools" do not contain "TypeScript and Python need a tenant claim in the token.", "Go needs a tenant claim when an entity has `scopeBy`.", "Each user of a tenant can permanently delete all files of that tenant.", "must have the tenant `default`, until the platform supplies buckets for other tenants" or "A user of a different tenant gets status 404."

  @api @edge-case @negative
  Scenario: [513.7] Document that an absent or empty policies list refuses all four file tools and note the folder-lookup exception
    When I read "docs/access-rules.md" in the CLI repo
    Then the "Storage policies" section states that an absent or empty `policies` list refuses `upload_file`, `list_files`, `download_file` and `delete_file` from an application user
    And the "Storage policies" section states that a call refused because no policy permits the operation sends no request to the platform storage API
    And the "Storage policies" section states that for `download_file` and `delete_file` with a `folder` policy, Go and Python first send a GET request for the object metadata to read the file name

  @api @regression @negative
  Scenario: [513.8] Reject invalid owner and extra-field policy examples against apsorc.schema.json and localSchemaCheck
    When I validate a minimal .apsorc with condition type "owner" using localSchemaCheck and apsorc.schema.json
    Then both reject the declaration
    When I validate a minimal .apsorc with condition type "signed-in" and claim "sub" using localSchemaCheck and apsorc.schema.json
    Then both reject the declaration
