@issue-469
Feature: Hosted storage tools for generated TypeScript services
  As the owner of a generated TypeScript service with storage
  I want its hosted MCP endpoint to serve file tools
  So that an authorized agent can use the files of its own tenant

  Background:
    Given .apsorc declares bucket "invoices" with public false and versioning true
    And the .apsorc has language "typescript" and a "jwt" auth block that maps a tenant claim
    And a local platform fixture has workspace "10", service "20" and environment "staging"
    And bucket "invoices" of tenant "default" in the fixture has a fixed bucket UUID
    And APSO_STORAGE_CONFIG has the fixture address, those IDs and that bucket UUID
    And APSO_STORAGE_SIGNING_KEY has the ES256 private key that the fixture trusts

  @e2e @smoke @positive
  Scenario: [469.1] Upload and download a file through hosted MCP
    Given I run "apso generate --language typescript --skip-format"
    And a user token for tenant "default" has permissions "storage:upload", "storage:write" and "storage:download"
    When an MCP client calls upload_file on "/mcp" with name "report.bin" and bytes 00 FF 10
    Then the platform fixture stores "report.bin" with bytes 00 FF 10 in bucket "invoices" of tenant "default"
    And the upload request has an "ApsoApplication" ES256 token with a lifetime of 60 seconds, issuer "apso:service:20:staging" and audience "apso-storage"
    And that token has serviceId "20", environmentId "staging", tenantId "default" and the user ID as sub
    When the MCP client calls download_file with name "report.bin"
    Then the tool result contains the bytes 00 FF 10
    And the download request has a new application token

  @e2e @regression @positive
  Scenario: [469.2] List files in the provisioned bucket through hosted MCP
    Given bucket "invoices" of tenant "default" contains "a.txt" and "b.txt"
    And a user token for tenant "default" has permission "storage:list"
    When an MCP client calls list_files on "/mcp"
    Then the tool result contains "a.txt" and "b.txt" with a versionId for each file

  @e2e @critical @security
  Scenario Outline: [469.3] Reject a caller without the required storage grant
    Given a user token for tenant "default" has each storage permission except "<permission>"
    And a RolePermission row gives "<permission>" to the role of that user
    When an MCP client calls <tool> on "/mcp"
    Then the tool result is an error with status 403
    And the platform fixture receives no storage request

    Examples:
      | tool          | permission       |
      | upload_file   | storage:upload   |
      | upload_file   | storage:write    |
      | download_file | storage:download |
      | list_files    | storage:list     |
      | delete_file   | storage:remove   |

  @e2e @critical @security
  Scenario: [469.4] Reject access to another tenant or provisioned service
    Given bucket "invoices" of tenant "default" contains "private.txt"
    And a user token for tenant "t2" has each storage permission
    When an MCP client calls download_file and delete_file with name "private.txt"
    Then each tool result is an error with status 404
    And each storage request path contains "/tenants/t2/" and each application token has tenantId "t2"
    And bucket "invoices" of tenant "default" contains "private.txt"
    When the MCP client adds tenant "default", workspace "11", service "21", environment "production" or bucket "other" to the arguments
    Then no storage request uses a value from those arguments

  @e2e @critical @negative
  Scenario: [469.5] Create no file link when the platform refuses the operator
    Given bucket "invoices" of tenant "default" contains "report.bin"
    When a user with each storage permission lists the tools on "/mcp"
    Then the tool list does not contain create_file_link
    When that user calls create_file_link on "/mcp"
    Then the tool result is an error and the platform fixture receives no link request
    When the platform fixture answers the link request with 401 or 403
    And a caller with the service API key and an operator session calls create_file_link on "/mcp/internal"
    Then the tool result is an error with that status and contains no link
    When a caller with only the service API key calls create_file_link on "/mcp/internal"
    Then the tool result is an error with status 401
    And the platform fixture receives no link request for that call

  @e2e @regression @positive
  Scenario: [469.6] Create a file link after platform authorization
    Given bucket "invoices" of tenant "default" contains "report.bin" at an older version and a current version
    And the platform fixture authorizes the operator session
    When a caller with the service API key and that operator session calls create_file_link on "/mcp/internal" for the older version
    Then the platform fixture receives 1 link request with "Bearer" and the operator session
    And the link request body has the older version
    And the list request for that call has an application token with tenantId "default" and sub "service:" plus the API key ID
    And the tool result contains the link that the platform fixture issued

  @e2e @critical @security
  Scenario: [469.7] Keep the operator session out of generated code and service configuration
    Given the authorized operator session contains "operator-session-fixture"
    And a user with each storage permission calls list_files on "/mcp"
    When a caller creates a file link on "/mcp/internal" with that session
    Then no project file, service environment value or log line contains "operator-session-fixture"
    And no log line contains the link, the service API key, the signing key or an application token
    When a second caller with only the service API key calls create_file_link on the same process
    Then the tool result is an error with status 401
    When the platform fixture revokes the operator and the first caller calls create_file_link again
    Then the tool result is an error and contains no link

  @e2e @regression @edge-case
  Scenario: [469.8] Delete only the selected file version
    Given bucket "invoices" of tenant "default" contains "report.bin" at two versions
    And a user token for tenant "default" has permission "storage:remove"
    When an MCP client calls delete_file for "report.bin" with the older version
    Then the platform fixture has the current version of "report.bin"
    And the platform fixture does not have the older version of "report.bin"

  @e2e @regression @positive
  Scenario: [469.9] Retain storage tools after regeneration
    Given I run "apso generate --language typescript --skip-format"
    And I run "apso generate --language typescript --skip-format" again
    Then the second generation changes no project file
    And the bootstrap file contains one mountMcp call
    When the regenerated service starts
    Then the tool list on "/mcp" contains upload_file, download_file, list_files and delete_file one time each
    When MCP scaffold_api generates the same project
    Then the files in "src/autogen/guards" do not change

  @e2e @regression @edge-case
  Scenario Outline: [469.10] Preserve generated services without storage
    Given a project .apsorc has <storage>
    And entity "Project" has mcp true
    And the generated files and package.json of the base commit are recorded
    When I run "apso generate --language typescript --skip-format"
    Then each generated file and package.json is equal to the recorded output

    Examples:
      | storage                |
      | no storage property    |
      | an empty buckets array |

  @e2e @critical @security
  Scenario: [469.11] Register no storage tool without a verified user caller
    Given the .apsorc has no auth block and entity "Project" has mcp true
    When I run "apso generate --language typescript --skip-format"
    Then the command succeeds
    And the output says that storage tools need an auth block
    And the generated code does not register the storage provider
    And the tool list on "/mcp/internal" has no storage tool

  @e2e @critical @negative
  Scenario Outline: [469.12] Fail closed when a provisioned storage setting is not available
    Given entity "Project" has mcp true
    And <setting> is <state>
    When the generated service starts
    Then the health route returns 200
    And the tool list on "/mcp" contains "list_projects" and no storage tool
    And the platform fixture receives no storage request
    And the log names <setting> and does not contain its value
    When the same service starts with no entity that has mcp
    Then the health route returns 200
    And a POST request to "/mcp" and a POST request to "/mcp/internal" each return 404

    Examples:
      | setting                  | state                                  |
      | APSO_STORAGE_CONFIG      | absent                                 |
      | APSO_STORAGE_CONFIG      | invalid JSON                           |
      | APSO_STORAGE_CONFIG      | an object with no workspaceId          |
      | APSO_STORAGE_CONFIG      | an object with a blank serviceId       |
      | APSO_STORAGE_CONFIG      | an object with environment "a/b"       |
      | APSO_STORAGE_CONFIG      | the JSON value null                    |
      | APSO_STORAGE_CONFIG      | an object with a buckets array         |
      | APSO_STORAGE_CONFIG      | an object with no bucket "invoices"    |
      | APSO_STORAGE_CONFIG      | an object with bucket ID "a/b"         |
      | APSO_STORAGE_CONFIG      | an object with apiUrl "not a url"      |
      | APSO_STORAGE_CONFIG      | an object with apiUrl "https://example.org/path" |
      | APSO_STORAGE_CONFIG      | an object with apiUrl "https://example.org/?" |
      | APSO_STORAGE_CONFIG      | an object with apiUrl "https://example.org/#" |
      | APSO_STORAGE_CONFIG      | an object with apiUrl " https://example.org" |
      | APSO_STORAGE_CONFIG      | an object with apiUrl "https://user:pass@example.org" |
      | APSO_STORAGE_CONFIG      | an object with apiUrl "http://example.org" |
      | APSO_STORAGE_CONFIG      | an object with apiUrl "https://example.org/.." |
      | APSO_STORAGE_CONFIG      | an object with apiUrl "https://@example.org" |
      | APSO_STORAGE_SIGNING_KEY | absent                                 |
      | APSO_STORAGE_SIGNING_KEY | not a private key                      |
      | APSO_STORAGE_SIGNING_KEY | an RSA private key                     |

  @e2e @regression @positive
  Scenario: [469.13] Add storage tools to an existing TypeScript service
    Given an existing project declares "@apso/mcp" at "0.5.0" and has the stock bootstrap without mountMcp
    When I run "apso generate --language typescript --skip-format"
    Then package.json declares "@apso/mcp" at "0.6.0"
    And the bootstrap file contains one mountMcp call
    And the output tells the user to run "npm install"
    When an existing project declares "@apso/mcp" at "0.5.0" and has a bootstrap with one mountMcp call
    And I run "apso generate --language typescript --skip-format"
    Then package.json declares "@apso/mcp" at "0.6.0"
    And the bootstrap file contains one mountMcp call
    When an existing project has a bootstrap that the CLI cannot change
    And I run "apso generate --language typescript --skip-format"
    Then the command fails and gives the manual mountMcp instruction

  @e2e @critical @security
  Scenario: [469.14] Refuse file access with only the service API key
    Given bucket "invoices" of tenant "default" contains "report.bin"
    When a caller with the service API key calls each of upload_file, download_file, list_files and delete_file on "/mcp/internal"
    Then each tool result is an error with status 403
    And the platform fixture receives no storage request
    When the caller adds an authorized operator session and calls download_file
    Then the tool result is an error with status 403
    When the caller with that session sends one JSON-RPC batch with create_file_link and download_file
    Then the create_file_link result contains a link
    And the download_file result is an error with status 403
    And the platform fixture receives no download request

  @e2e @critical @security
  Scenario: [469.15] Require sign-in for a service that has only storage tools
    Given no entity has mcp
    When an MCP client lists the tools on "/mcp" without a token
    Then the response status is 401
    When an MCP client lists the tools on "/mcp" with only the service API key
    Then the response status is 401
    When a user token for tenant "default" lists the tools on "/mcp"
    Then the tool list contains upload_file, download_file, list_files and delete_file
    When a user token whose aud is MCP_RESOURCE_URL calls GET "/Projects"
    Then the response status is 403
    When a caller with only an operator session lists the tools on "/mcp/internal"
    Then the response status is 401

  @api @regression @negative
  Scenario: [469.17] Warn when the sign-in provider maps no tenant
    Given the auth block maps no tenant claim
    When I run "apso generate --language typescript --skip-format"
    Then the command succeeds
    And the output says that storage tools refuse tokens without a tenant
    When I run "apso schema validate --local"
    Then the output contains the same warning

  @e2e @critical @edge-case
  Scenario: [469.18] Do not select a bucket when .apsorc declares two buckets
    Given .apsorc declares buckets "invoices" and "avatars"
    When I run "apso generate --language typescript --skip-format"
    Then the command succeeds
    And the output says that hosted storage tools need exactly one bucket
    And the generated code does not register the storage provider
    When I run "apso schema validate --local"
    Then the output contains the same warning
    When I remove the auth block from .apsorc and run "apso generate --language typescript --skip-format"
    Then the output has one storage warning, and it says that storage tools need an auth block

  @e2e @regression @security
  Scenario: [469.19] Require the storage grant as an OAuth scope when auth.scopes is true
    Given the auth block has scopes true and no entity has mcp
    When an MCP client reads "/.well-known/oauth-protected-resource/mcp"
    Then scopes_supported contains "storage:upload", "storage:write", "storage:list", "storage:download" and "storage:remove"
    When a user token has "storage:list" in permissions and not in scope
    And an MCP client calls list_files on "/mcp" with that token
    Then the tool result is an error with status 403
    When a user token has "storage:list" in scope and not in permissions
    And an MCP client calls list_files on "/mcp" with that token
    Then the tool result is an error with status 403
    When a user token has "storage:list" in permissions and a scope claim that is a JSON array with "storage:list"
    And an MCP client calls list_files on "/mcp" with that token
    Then the tool result is an error with status 403
    When a user token has "storage:list" in permissions and in a space-separated scope claim
    And an MCP client calls list_files on "/mcp" with that token
    Then the tool result is not an error
    When a caller with the service API key and an authorized operator session calls create_file_link on "/mcp/internal"
    Then the tool result contains the link that the platform fixture issued
    When the service is generated again with scopes false and starts
    And an MCP client reads "/.well-known/oauth-protected-resource/mcp"
    Then the response contains no "storage:" scope name

  @e2e @critical @edge-case @security
  Scenario Outline: [469.20] Send only a valid tenant to the platform
    Given a user token has <tenant> and each storage permission
    When an MCP client calls list_files on "/mcp"
    Then <result>

    Examples:
      | tenant                                  | result                                                        |
      | the number 7 as tenant claim            | the storage request path contains "/tenants/7/"               |
      | no tenant claim                         | the tool result has status 403 and no storage request is sent |
      | an empty tenant claim                   | the tool result has status 403 and no storage request is sent |
      | tenant claim ".."                       | the tool result has status 403 and no storage request is sent |
      | tenant claim "a/b"                      | the tool result has status 403 and no storage request is sent |
      | a tenant claim of 129 letters           | the tool result has status 403 and no storage request is sent |

  @e2e @regression @positive
  Scenario: [469.22] Generate storage tools in a new project with scaffold_api
    Given a new project has the stock bootstrap without mountMcp
    When MCP scaffold_api generates the project
    Then package.json declares "@apso/mcp" at "0.6.0"
    And the bootstrap file contains one mountMcp call
    When MCP scaffold_api generates a new project without an auth block
    Then the result says that storage tools need an auth block
    And the bootstrap file contains no mountMcp call

  @e2e @regression @edge-case
  Scenario: [469.23] Remove storage from a service that has only storage tools
    Given an existing project has storage tools and no entity has mcp
    When I remove the storage property from .apsorc
    And I run "apso generate --language typescript --skip-format"
    Then "src/autogen/guards/storage.ts" does not exist
    When the regenerated service starts
    Then the health route returns 200
    And a POST request to "/mcp" and a POST request to "/mcp/internal" each return 404

  @e2e @critical @security
  Scenario: [469.24] Keep the operator session out of entity tool requests
    Given entity "Project" has mcp true
    And bucket "invoices" of tenant "default" contains "report.bin"
    And the platform fixture authorizes the operator session
    And the operator session contains "operator-session-fixture"
    When a caller with the service API key and that session calls list_projects on "/mcp/internal"
    Then the tool result is not an error
    And the Project route handler receives no header that contains "operator-session-fixture"
    When that caller sends one JSON-RPC batch with list_projects and create_file_link for "report.bin"
    Then the create_file_link result contains a link
    And the Project route handler receives no header that contains "operator-session-fixture"
    When a user calls list_projects on "/mcp"
    Then the tool result is not an error
    When the service starts again without APSO_STORAGE_CONFIG
    And the caller with the service API key and that session calls list_projects on "/mcp/internal"
    Then no middleware receives a "GET /Projects" request with a header that contains "operator-session-fixture"

  @api @regression @negative
  Scenario: [469.25] Warn when the sign-in provider maps no permissions claim
    Given the auth block has provider "clerk" and no permissions claim
    When I run "apso generate --language typescript --skip-format"
    Then the command succeeds
    And the output says that storage tools need auth.claims.permissions
    When I run "apso schema validate --local"
    Then the output contains the same warning

  @api @critical @negative
  Scenario: [469.26] Reject an entity tool that has a storage tool name
    Given entity "File" has mcp true
    When I run "apso generate --language typescript --skip-format"
    Then the command exits 1 and writes no files
    And the error names "File", "list_files" and "delete_file"
    When I run "apso schema validate --local"
    Then the error names "File", "list_files" and "delete_file"
    When I run "apso generate --language typescript --skip-format" with entity "FileLink" and mcp ["create"] in place of entity "File"
    Then the command exits 1 and the error names "FileLink" and "create_file_link"
    When I remove the storage property from .apsorc and run "apso generate --language typescript --skip-format"
    Then the command succeeds

  @e2e @critical @security
  Scenario Outline: [469.27] Apply the internal rules to a caller with a gateway service token
    Given APSO_SERVICE_TOKEN_JWKS_URL, APSO_SERVICE_TOKEN_ISSUER and APSO_SERVICE_ID are set and APSO_API_KEY is not set
    And entity "Project" has mcp true
    And bucket "invoices" of tenant "default" contains "report.bin"
    And a caller has a valid x-apso-service-token with sub "<sub>" and an authorized operator session
    When the caller calls create_file_link for "report.bin" on "/mcp/internal"
    Then the tool result contains the link that the platform fixture issued
    And the list request for that call has an application token with tenantId "default" and sub "<token_sub>"
    When the caller calls download_file for "report.bin"
    Then the tool result is an error with status 403
    When the caller calls list_projects
    Then the Project route handler receives no Authorization header

    Examples:
      | sub      | token_sub      |
      | apikey:5 | service:5      |
      | user:9   | service:user:9 |

  @api @regression @edge-case
  Scenario Outline: [469.28] Give no TypeScript storage message for another language
    Given the .apsorc has language "<language>", no auth block and entity "File" with mcp true
    When I run "apso generate --language <language> --skip-format"
    Then the command succeeds
    And the output has <warnings> and no warning about exactly one bucket, a tenant claim or a permissions claim

    Examples:
      | language | warnings                                                             |
      | python   | the one warning that the storage tools need an auth block            |
      | go       | the one warning that the storage tools need an auth block            |

  @api @regression @edge-case
  Scenario: [469.29] Generate storage tools for a GraphQL service
    Given a project has apiType "graphql" and the stock GraphQL bootstrap
    And entity "File" has mcp true
    When I run "apso generate --language typescript --skip-format"
    Then the command succeeds
    And "src/autogen/guards/storage.ts" exists and GuardsModule registers its provider
    And package.json declares "@apso/mcp" at "0.6.0"
    And the bootstrap file contains one mountMcp call
