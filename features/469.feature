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
    Then package.json declares "@apso/mcp" at "^0.7.0"
    And the bootstrap file contains one mountMcp call
    And the output tells the user to run "npm install"
    When an existing project declares "@apso/mcp" at "0.5.0" and has a bootstrap with one mountMcp call
    And I run "apso generate --language typescript --skip-format"
    Then package.json declares "@apso/mcp" at "^0.7.0"
    And the bootstrap file contains one mountMcp call
    When an existing project has a bootstrap that the CLI cannot change
    And I run "apso generate --language typescript --skip-format"
    Then the command fails and gives the manual mountMcp instruction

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
    Then package.json declares "@apso/mcp" at "^0.7.0"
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
    And package.json declares "@apso/mcp" at "^0.7.0"
    And the bootstrap file contains one mountMcp call
