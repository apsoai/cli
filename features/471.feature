@issue-471
Feature: Hosted storage tools for Go services
  As an owner of a generated Go service with storage
  I want the hosted MCP endpoint to serve file tools
  So that signed-in users can use files in the storage of the service

  Background:
    Given a Go service generated with a "jwt" auth block and the storage bucket "invoices" is running
    And APSO_STORAGE_CONFIG has workspace "11", service "22", environment "staging" and bucket "invoices" with the ID "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    And the service has the storage signing key of service "22" in "staging"
    And a storage API stub verifies the application token, the tenant and the grant of each request
    And the stub binds that bucket to tenant "org_a"
    And "user_1" is a signed-in user with the tenant claim "org_a"

  @e2e @smoke @positive
  Scenario: [471.1] Upload and download a file through hosted MCP
    When "user_1" lists the tools on "/mcp"
    Then the tools are "delete_file", "download_file", "list_files" and "upload_file"
    When "user_1" calls upload_file with bucket "invoices", name "a.bin", an attemptId UUID and the bytes 00 FF 10
    Then the result has an object ID, a version ID and size 3
    When "user_1" calls list_files with bucket "invoices"
    Then the result has the name "a.bin" and that version ID
    When "user_1" calls download_file with that object ID and version ID
    Then contentBase64 decodes to the bytes 00 FF 10
    And each stub request has a path that starts with "/workspaces/11/services/22/environments/staging/tenants/org_a/storage/buckets/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/"

  @e2e @critical @security
  Scenario Outline: [471.2] Reject a caller without the required storage grant
    Given the file "a.bin" exists in bucket "invoices"
    And the stub does not grant "<grant>" to the key of the service
    When "user_1" calls <tool> with valid arguments for "a.bin"
    Then the tool result is an error that says "HTTP 403"
    And the stub stores no file and removes no version

    Examples:
      | tool          | grant    |
      | upload_file   | upload   |
      | list_files    | list     |
      | download_file | download |
      | delete_file   | remove   |

  @e2e @critical @security
  Scenario: [471.3] Reject access to another tenant or provisioned service
    Given tenant "org_a" has the file "a.bin"
    When a user with the tenant claim "org_b" calls download_file and delete_file with the IDs of "a.bin"
    Then each tool result is an error that says "HTTP 404"
    And the stub receives each request under "/tenants/org_b/"
    And "a.bin" still has its version
    When the user of "org_b" calls list_files with the additional argument "tenant", "workspace", "service" or "environment"
    Then each tool result is an error and the stub receives no request
    When a user with the tenant claim "../org_a" calls list_files
    Then the tool result is an error and the stub receives no request
    When the service has the signing key of service "99" and "user_1" calls list_files
    Then the tool result is an error that says "HTTP 401"

  @e2e @critical @negative @security
  Scenario: [471.4] Omit create_file_link when the platform refuses the operator
    When "user_1" lists the tools with no "x-apso-operator-token" header
    Then the tools do not include "create_file_link"
    And the stub receives no operator request
    When "user_1" sends an operator token and the stub answers 401, 403, 404 or 503
    Then the tools do not include "create_file_link"
    And the tools include "list_files"
    When the stub does not answer the operator request in 5 seconds
    Then the tools do not include "create_file_link"
    When "user_1" sends two "x-apso-operator-token" headers
    Then the tools do not include "create_file_link"
    When "user_1" calls create_file_link with a refused operator token
    Then the call fails and the stub receives no link request

  @e2e @regression @positive
  Scenario: [471.5] Create a file link after platform authorization
    Given the file "a.bin" exists in bucket "invoices"
    And the stub permits the operator token for tenant "org_a"
    When "user_1" lists the tools with that "x-apso-operator-token" header
    Then the tools include "create_file_link"
    When "user_1" calls create_file_link with the object ID, the version ID and expiresIn 600
    Then the tool result has "url" and expiresIn 600
    And the stub receives 1 link request with the operator token as its Bearer token
    And each operator request has the header "X-Workspace-Id" equal to "11"
    When the stub permits the tool list but answers the link request with 403
    Then the tool result is an error that says "HTTP 403"

  @e2e @critical @security
  Scenario: [471.6] Keep the operator session out of the service
    Given an entity in .apsorc has mcp set to true
    When "user_1" calls create_file_link and an entity tool with the operator token "operator-secret"
    Then the generated files, the service environment and the service log do not contain "operator-secret"
    And no tool result contains "operator-secret"
    And the entity route does not receive the "x-apso-operator-token" header
    When "user_1" lists the tools with no operator token
    Then the tools do not include "create_file_link"

  @e2e @regression @edge-case
  Scenario: [471.7] Delete only the selected file version
    Given the file "a.bin" has the versions "11111111-1111-4111-8111-111111111111" and "22222222-2222-4222-8222-222222222222"
    When "user_1" calls delete_file with version "11111111-1111-4111-8111-111111111111"
    Then the stub removes only version "11111111-1111-4111-8111-111111111111"
    And download_file returns the bytes of version "22222222-2222-4222-8222-222222222222"
    When "user_1" calls delete_file with no versionId, with "all" and with "../x"
    Then each tool result is an error that names "versionId"
    And the stub receives no DELETE request for those calls

  @e2e @regression @positive
  Scenario: [471.8] Retain storage tools after regeneration
    Given no entity in .apsorc has mcp
    When I run "apso generate --language go" two times
    Then "cmd/main.go" contains "routes.MountMCP" 1 time
    And "autogen/routes/storage.go" is the same after each run
    And the restarted service lists the same storage tools

  @e2e @regression @edge-case
  Scenario: [471.9] Preserve generated services without storage
    Given .apsorc has no storage block or has an empty buckets array
    When I run "apso generate --language go"
    Then the generated files are equal to the files that the base commit generates
    And the tools of a service with an mcp entity are only the entity tools

  @e2e @critical @security
  Scenario: [471.10] Serve no storage tool to a service caller
    Given an entity in .apsorc has mcp set to true
    When I list the tools on "/mcp/internal" with the service API key
    Then the tools include the entity tools and no storage tool
    When I call list_files on "/mcp/internal" with that key
    Then the call fails and the stub receives no request
    When a client sends no credential to "/mcp"
    Then the response status is 401

  @e2e @critical @negative
  Scenario: [471.11] List no storage tools without a valid storage configuration
    Given an entity in .apsorc has mcp set to true
    And APSO_STORAGE_CONFIG is absent, has invalid JSON or has the apiUrl "http://example.org"
    When "user_1" lists the tools on "/mcp"
    Then the tools include the entity tools and no storage tool
    And an entity tool call succeeds
    When APSO_STORAGE_CONFIG is valid and APSO_STORAGE_SIGNING_KEY is absent or is not a P-256 key
    Then the tools on "/mcp" include the entity tools and no storage tool
    And the service log names the incorrect variable and does not contain its value

  @api @regression @edge-case
  Scenario: [471.12] Refuse a storage tool name that an entity uses
    Given .apsorc has the storage bucket "invoices" and an entity "File" with mcp set to true
    When I run "apso generate --language go"
    Then the command exits 1 and writes no files
    And the error names "File", "list_files" and "delete_file"
    When I run "apso schema validate --local"
    Then the error names "File", "list_files" and "delete_file"

  @api @regression @negative
  Scenario: [471.13] Generate no storage tool without a sign-in provider
    Given .apsorc has the storage bucket "invoices" and no auth block
    When I run "apso generate --language go"
    Then the command exits 0
    And the output says that the storage tools need an auth block
    And "autogen/routes/storage.go" does not exist

  @e2e @regression @negative
  Scenario: [471.14] Report a transfer that cannot complete
    When "user_1" calls upload_file and download_file for a file of 1048576 bytes
    Then each call succeeds
    When "user_1" calls upload_file with 1048577 bytes
    Then the tool result is an error and the stub receives no request
    When "user_1" calls download_file for a stored file of 1048577 bytes
    Then the tool result is an error that says "1 MiB"
    When the stub answers upload_file with 403 and the code "STORAGE_DISABLED"
    Then the tool result is an error that says "Storage returned HTTP 403 (STORAGE_DISABLED)."
    When the stub sends fewer download bytes than its Content-Length
    Then the tool result is an error without file content
    When the stub closes the connection during an upload
    Then the tool result is an error and the stub receives that upload 1 time
    When the stub answers with a redirect
    Then the tool result is an error and the redirect target receives no request

  @e2e @regression @edge-case
  Scenario: [471.15] Remove the storage tools when the declaration is removed
    Given a generated service has storage tools and no entity has mcp
    When I remove storage from .apsorc and run "apso generate --language go"
    Then "autogen/routes/storage.go" and "autogen/routes/mcp.go" do not exist
    And "cmd/main.go" does not contain "routes.MountMCP"
    And "go build ./..." exits 0
    Given a generated service has storage tools and an entity with mcp set to true
    When I remove storage from .apsorc and run "apso generate --language go"
    Then "autogen/routes/storage.go" does not exist
    And an entity tool call succeeds

  @e2e @regression @edge-case
  Scenario: [471.16] Download the selected file version
    Given the file "a.bin" has the versions "11111111-1111-4111-8111-111111111111" and "22222222-2222-4222-8222-222222222222"
    When "user_1" calls download_file with version "11111111-1111-4111-8111-111111111111"
    Then contentBase64 decodes to the bytes of version "11111111-1111-4111-8111-111111111111"

  @e2e @critical @security
  Scenario: [471.17] Use the default tenant only for a service without tenants
    Given an entity in .apsorc has scopeBy "organizationId" or "userId"
    When a user with no tenant claim calls list_files
    Then the tool result says "No tenant in the auth context"
    And the stub receives no request
    Given no entity in .apsorc has scopeBy
    When a user with no tenant claim calls list_files
    Then the stub receives 1 request under "/tenants/default/"

  @e2e @critical @security
  Scenario: [471.18] Send only a short application token to the platform
    When "user_1" calls list_files
    Then the stub receives an ES256 "ApsoApplication" token that the key of service "22" signed
    And the token has issuer "apso:service:22:staging" and audience "apso-storage"
    And the token has subject "user_1" and tenantId "org_a"
    And the token expires 60 seconds or less after the request
    And no stub request contains the sign-in token of "user_1"
    And no generated file, service log line or tool result contains the signing key

  @e2e @critical @negative
  Scenario: [471.19] Stop startup when a custom tool uses a storage tool name
    Given hand-written code calls RegisterMCPTool with the name "upload_file"
    When the service starts, with or without APSO_STORAGE_CONFIG
    Then startup fails with an error that names "upload_file"

  @e2e @critical @security
  Scenario: [471.20] Use only the buckets that .apsorc declares
    Given APSO_STORAGE_CONFIG has the buckets "invoices" and "payroll"
    When "user_1" lists the tools on "/mcp"
    Then the bucket enum of each storage tool is "invoices"
    When "user_1" calls list_files with bucket "payroll"
    Then the tool result is an error and the stub receives no request
    When APSO_STORAGE_CONFIG has only the bucket "payroll"
    Then the tools on "/mcp" do not include a storage tool

  @e2e @regression @negative
  Scenario: [471.21] Reject invalid tool arguments before a storage request
    When "user_1" calls list_files with limit 0, with limit 1.5 and with limit 1001
    And "user_1" calls upload_file with an invalid attemptId, with name "../a.bin" and with invalid Base64
    And "user_1" calls download_file with an uppercase objectId
    Then each tool result is an error that names the argument
    And the stub receives no request

  @e2e @regression @positive
  Scenario: [471.22] List files with a limit, a cursor and a filter
    Given bucket "invoices" has the files "a.bin", "ab.bin" and "c.bin"
    When "user_1" calls list_files with filter "a" and limit 1
    Then the stub receives the query "limit=1" and "filter=a"
    And the result has 1 file, hasMore true and a nextCursor
    When "user_1" calls list_files with filter "a", limit 1 and that cursor
    Then the result has the other file and hasMore false
