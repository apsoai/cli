@issue-470
Feature: Hosted storage tools for generated Python services
  As a developer of a Python service with declared storage buckets
  I want the hosted MCP endpoint to serve file tools
  So that signed-in users can use the files of the service through an MCP client

  Background:
    Given a generated Python service with a "jwt" auth block and the storage bucket "invoices" is running
    And the auth block has the algorithm "ES256" and a tenant claim
    And a storage API stub verifies the application token, the tenant and the grant of each request
    And APSO_STORAGE_CONFIG has workspace "1", service "2" and environment "staging"
    And APSO_STORAGE_CONFIG has the bucket "invoices"
    And the bucket "invoices" has a "signed-in" policy with operations "upload", "list", "download" and "remove"

  @e2e @smoke @positive
  Scenario: [470.1] Upload and download a file through hosted MCP
    Given a user token for tenant "1" and the storage grants "upload" and "download"
    And the upload arguments have name "a.bin", mimeType "application/octet-stream" and an attemptId UUID
    When the user calls upload_file on "/mcp" with bucket "invoices" and the bytes [0, 255, 128]
    And the user calls download_file with the returned objectId and versionId
    Then contentBase64 decodes to the bytes [0, 255, 128]
    And the stub receives the two requests under "/workspaces/1/services/2/environments/staging/tenants/default/storage/buckets/"
    And the upload request has the header "X-Upload-Attempt-Id" equal to that attemptId
    And each request has an "ApsoApplication" token that the storage signing key signed, not the user token

  @e2e @critical @positive
  Scenario: [470.2] List the storage tools when storage is enabled
    Given no entity in .apsorc has mcp
    When a signed-in user lists the tools on "/mcp"
    Then the tools are "delete_file", "download_file", "list_files" and "upload_file"
    And a list_files call with bucket "invoices" returns the objectId and versionId of each file of the storage tenant "default"

  @e2e @critical @security
  Scenario: [470.3] Reject a caller without the required storage grant
    Given the storage grant for one operation is absent
    When the user calls the tool for that operation
    Then the tool result is an error that says "HTTP 403"
    And the result is the same for "upload", "download", "list" and "remove"
    And the stub stores no file and removes no version

  @e2e @critical @security
  Scenario: [470.4] Use one storage tenant for the users of each organization
    Given the storage tenant "default" has the file "a.bin"
    When a user of tenant "1" and a user of tenant "2" call download_file with the objectId and versionId of "a.bin"
    Then no tool result is an error
    And the stub receives each request under "/tenants/default/"
    When the user of tenant "2" calls list_files with the argument tenant "1"
    Then the tool result is an error and the stub receives no request
    And "a.bin" still has its version

  @e2e @critical @security
  Scenario: [470.5] Reject access to another provisioned service
    Given APSO_STORAGE_SIGNING_KEY is the signing key of a different service
    When the user calls list_files with bucket "invoices"
    Then the tool result is an error that says "HTTP 401"
    When the user calls list_files with bucket "payroll"
    Then the tool result is an error and the stub receives no request

  @e2e @critical @negative
  Scenario: [470.6] Omit create_file_link when the platform refuses the operator
    When a signed-in user lists the tools on "/mcp" with no "x-apso-operator-token" header
    Then the tools do not include "create_file_link"
    When the user sends an operator token and the stub answers 401, 404, 503 or canAdminister false
    Then the tools do not include "create_file_link"
    And the tools include "list_files"

  @e2e @regression @positive
  Scenario: [470.7] Create a file link after platform authorization
    Given the stub answers canAdminister true for the operator token
    When the user lists the tools on "/mcp" with that "x-apso-operator-token" header
    Then the tools include "create_file_link"
    When the user calls create_file_link with objectId, versionId and expiresIn 3600
    Then the stub receives 1 link request with the header "Authorization" equal to "Bearer " and the operator token
    And the tool result has "url" and expiresIn 3600

  @e2e @critical @security
  Scenario: [470.8] Refuse a link after the operator loses access
    Given the user listed "create_file_link" with a permitted operator token
    When the stub answers the link request with 403
    Then the tool result is an error that says "HTTP 403"
    When the user calls create_file_link with no "x-apso-operator-token" header
    Then the tool result is an error and the stub receives no link request

  @e2e @regression @edge-case
  Scenario: [470.9] Delete only the selected file version
    Given the file "a.bin" has the versions "v1" and "v2"
    When the user calls delete_file with the versionId of "v1"
    Then the stub receives 1 DELETE request with the version of "v1"
    And download_file returns an error for "v1" and the original bytes for "v2"

  @e2e @critical @negative
  Scenario: [470.10] Reject a delete without one explicit version
    When the user calls delete_file with no versionId, and then with versionId "all"
    Then each tool result is an error that names "versionId"
    And the stub receives no DELETE request

  @e2e @regression @positive
  Scenario: [470.11] Retain storage tools after regeneration
    When I run "apso generate --skip-format" two times
    Then "app/main.py" contains "mount_mcp(app)" 1 time
    And "app/autogen/storage.py" is the same after each run
    And the restarted service lists the same storage tools

  @e2e @regression @edge-case
  Scenario: [470.12] Preserve generated services without storage
    Given a .apsorc with no storage block
    And one entity has mcp set to true and one entity has no mcp
    When I run "apso generate --skip-format"
    Then the generated files are equal to the files that the base commit generates
    And "app/autogen/storage.py" does not exist
    When I add the storage bucket "invoices" and run the command
    And I remove the bucket and run the command again
    Then the generated files are equal to the files from the first run

  @e2e @critical @security
  Scenario: [470.13] Keep operator sessions out of generated code and service configuration
    Given a user calls create_file_link with the operator token "operator-secret"
    Then the generated files, "pyproject.toml" and the service environment do not contain "operator-secret"
    And the service log does not contain "operator-secret" or the user token
    And a tool call for an entity route does not forward the "x-apso-operator-token" header
    And the next request with no operator token does not list "create_file_link"

  @e2e @critical @security
  Scenario: [470.14] Omit storage tools for an API key caller
    Given an entity in .apsorc has mcp set to true
    When I list the tools on "/mcp/internal" with the service API key
    Then the tools do not include a storage tool
    When I call list_files on "/mcp/internal" with that key
    Then the tool result is an error that says "Unknown tool list_files"
    And the stub receives no request

  @e2e @critical @negative
  Scenario: [470.15] Omit storage tools when the storage binding is absent or invalid
    Given an entity in .apsorc has mcp set to true
    And APSO_STORAGE_CONFIG is absent, has invalid JSON or has the apiUrl "http://example.org"
    When a signed-in user lists the tools on "/mcp"
    Then the tools include the entity tools and no storage tool
    And the service log has 1 line that says "[apso] The storage tools are off. Absent, not valid or without a bucket from .apsorc: APSO_STORAGE_CONFIG"

  @api @critical @negative
  Scenario: [470.16] Reject an entity tool that has a storage tool name
    Given a .apsorc with the storage bucket "invoices" and an entity "File" with mcp set to true
    When I run "apso generate --skip-format"
    Then the command exits 1 and writes no files
    And the error names "File", "list_files" and "delete_file"
    When I run "apso schema validate --local"
    Then the error names "File", "list_files" and "delete_file"

  @e2e @regression @edge-case
  Scenario: [470.17] Limit a file transfer to 1 MiB
    When the user calls upload_file with 1048576 bytes
    Then the upload completes
    When the user calls upload_file with 1048577 bytes
    Then the tool result is an error and the stub receives no request
    When the user calls download_file for a stored file of 1048577 bytes
    Then the tool result is an error that says "1 MiB"

  @api @regression @edge-case
  Scenario: [470.18] Generate no storage tools without an auth block
    Given a .apsorc with the storage bucket "invoices", no auth block and no mcp entity
    When I run "apso generate --skip-format"
    Then the command exits 0
    And the CLI logs that storage tools need an auth block
    And "app/autogen/storage.py" and "app/autogen/mcp.py" do not exist

  @e2e @critical @security
  Scenario: [470.19] Accept a storage call without a tenant claim
    Given a user token with no tenant claim
    When the user calls list_files with bucket "invoices"
    Then the tool result is not an error
    And the stub receives the request under "/tenants/default/"

  @e2e @critical @negative
  Scenario: [470.20] Stop startup when a custom route uses a storage tool name
    Given a hand-written route has mcp_tool with the name "upload_file"
    When the service starts, with or without APSO_STORAGE_CONFIG
    Then startup fails with an error that names "upload_file"

  @e2e @critical @security
  Scenario: [470.21] Return a storage failure without private data
    When the stub answers list_files with status 302, status 503 or a closed connection
    Then each tool result is an error
    And the service sends no second request
    And the tool result and the service log do not contain the response body, the query string or the user token
    When the stub answers upload_file with 403 and the code "STORAGE_DISABLED"
    Then the tool result is an error that says "Storage returned HTTP 403 (STORAGE_DISABLED)."

  @e2e @regression @negative
  Scenario: [470.22] Reject invalid tool arguments before a storage request
    When the user calls list_files with limit true and with limit 1001
    And the user calls create_file_link with expiresIn 0 and with an uppercase objectId
    And the user calls upload_file with an invalid attemptId and with a line break in mimeType
    Then each tool result is an error that names the argument
    And the stub receives no request

  @e2e @critical @security
  Scenario: [470.23] Use only the buckets that .apsorc declares
    Given APSO_STORAGE_CONFIG has the buckets "invoices" and "payroll"
    When a signed-in user lists the tools on "/mcp"
    Then the bucket enum of each storage tool is "invoices"
    When APSO_STORAGE_CONFIG has only the bucket "payroll"
    Then the tools on "/mcp" do not include a storage tool

  @e2e @critical @security
  Scenario: [470.24] Keep the tenant claim of the user out of the storage path
    Given a user token with the tenant claim "1/storage?x", ".." or "."
    When the user calls list_files with bucket "invoices"
    Then the tool result is not an error
    And the stub receives a request under "/tenants/default/storage/"
    And no request path contains the tenant claim
