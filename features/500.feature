@issue-500
Feature: File links for the tenant of the user in generated TypeScript services
  As a platform operator who uses a generated TypeScript service
  I want create_file_link to use the tenant of the signed-in user
  So that I can share a file that a user of that tenant uploaded

  Background:
    Given .apsorc declares bucket "invoices" with public false and versioning true
    And the .apsorc has language "typescript" and a "jwt" auth block that maps a tenant claim
    And a local platform fixture has workspace "10", service "20" and environment "staging"
    And bucket "invoices" of tenant "org_1" in the fixture has a fixed bucket UUID
    And APSO_STORAGE_CONFIG has the fixture address, those IDs and that bucket UUID
    And APSO_STORAGE_SIGNING_KEY has the ES256 private key that the fixture trusts

  @e2e @smoke @positive
  Scenario: [500.1] Create and fetch a file link for a file of tenant "org_1"
    Given the platform fixture authorizes the operator session
    And a user token for tenant "org_1" has each storage permission
    When an MCP client calls upload_file on "/mcp" with name "report.bin" and bytes 00 FF 10
    And that user calls create_file_link for "report.bin" on "/mcp" with the operator session in the header "X-Apso-Operator-Token"
    Then the tool result contains the link that the platform fixture issued
    And the platform fixture receives 1 link request with "Bearer" and the operator session
    And the link request path contains "/tenants/org_1/"
    And the list request for that call has an application token with tenantId "org_1" and the user ID as sub
    When a client with no credential fetches the link
    Then the response status is 200
    And the response body has the bytes 00 FF 10

  @e2e @critical @positive
  Scenario: [500.2] List create_file_link when the request has the operator header
    Given the platform fixture authorizes the operator session
    When a user of tenant "org_1" lists the tools on "/mcp" with the header "X-Apso-Operator-Token"
    Then the tool list contains upload_file, download_file, list_files, delete_file and create_file_link one time each

  @e2e @critical @negative
  Scenario: [500.3] Omit and refuse create_file_link without the operator header
    Given bucket "invoices" of tenant "org_1" contains "report.bin"
    And the platform fixture authorizes the operator session
    When a user of tenant "org_1" with each storage permission lists the tools on "/mcp" without the header "X-Apso-Operator-Token"
    Then the tool list contains upload_file, download_file, list_files and delete_file
    And the tool list does not contain create_file_link
    When that user calls create_file_link for "report.bin" on "/mcp" without that header
    Then the tool result is an error with status 401
    And the platform fixture receives no link request

  @e2e @critical @negative
  Scenario Outline: [500.4] Create no file link when the platform refuses the operator session
    Given bucket "invoices" of tenant "org_1" contains "report.bin"
    And the platform fixture answers the link request with <status>
    When a user of tenant "org_1" with each storage permission calls create_file_link for "report.bin" on "/mcp" with the operator session
    Then the platform fixture receives 1 link request with "Bearer" and the operator session
    And the tool result is an error with status <status> and contains no link

    Examples:
      | status |
      | 401    |
      | 403    |

  @e2e @critical @security
  Scenario: [500.5] Refuse a file link for a file of a different tenant
    Given bucket "invoices" of tenant "org_1" contains "report.bin"
    And the platform fixture authorizes the operator session
    When a user of tenant "t2" with each storage permission calls create_file_link for "report.bin" on "/mcp" with the operator session
    Then the tool result is an error with status 404 and contains no link
    And the platform fixture receives no link request
    And each storage request path contains "/tenants/t2/" and each application token has tenantId "t2"
    When that user adds tenant "org_1" to the arguments and calls create_file_link again
    Then the tool result is an error and contains no link
    And no storage request path contains "/tenants/org_1/"

  @e2e @critical @security
  Scenario Outline: [500.6] Give a caller with only the service API key no storage tool
    Given bucket "invoices" of tenant "org_1" contains "report.bin"
    And the platform fixture authorizes the operator session
    When a caller with the service API key and <session> lists the tools on "/mcp/internal"
    Then the tool list does not contain create_file_link
    When that caller calls each of upload_file, download_file, list_files and delete_file on "/mcp/internal"
    Then each tool result is an error with status 403
    When that caller calls create_file_link for "report.bin" on "/mcp/internal"
    Then the tool result is an error and contains no link
    And the platform fixture receives no storage request

    Examples:
      | session                                                  |
      | no operator session                                      |
      | the operator session in the X-Apso-Operator-Token header |
      | the operator session in the Authorization header         |

  @e2e @critical @security
  Scenario Outline: [500.7] Give a caller with a gateway service token no storage tool
    Given APSO_SERVICE_TOKEN_JWKS_URL, APSO_SERVICE_TOKEN_ISSUER and APSO_SERVICE_ID are set and APSO_API_KEY is not set
    And entity "Project" has mcp true
    And bucket "invoices" of tenant "org_1" contains "report.bin"
    And the platform fixture authorizes the operator session
    And a caller has a valid x-apso-service-token with sub "<sub>" and the operator session in the headers "X-Apso-Operator-Token" and "Authorization"
    When that caller calls each of upload_file, download_file, list_files and delete_file on "/mcp/internal"
    Then each tool result is an error with status 403
    When that caller calls create_file_link for "report.bin" on "/mcp/internal"
    Then the tool result is an error and contains no link
    And the platform fixture receives no storage request
    When that caller calls list_projects on "/mcp/internal"
    Then the tool result is not an error
    And the Project route handler receives no Authorization header and no "X-Apso-Operator-Token" header

    Examples:
      | sub      |
      | apikey:5 |
      | user:9   |

  @e2e @critical @security
  Scenario: [500.8] Refuse each storage tool for a user token with no tenant claim
    Given the platform fixture authorizes the operator session
    And a user token has no tenant claim and each storage permission
    When that user calls each of upload_file, download_file, list_files, delete_file and create_file_link on "/mcp" with the operator session
    Then each tool result is an error with status 403
    And the platform fixture receives no storage request

  @e2e @critical @security
  Scenario Outline: [500.9] Create a file link for a user without the download permission
    Given bucket "invoices" of tenant "org_1" contains "report.bin"
    And the platform fixture authorizes the operator session
    And a user token for tenant "org_1" has <permissions>
    When that user calls create_file_link for "report.bin" on "/mcp" with the operator session
    Then the tool result contains the link that the platform fixture issued
    And the platform fixture receives 1 link request with "Bearer" and the operator session
    And the link request path contains "/tenants/org_1/"

    Examples:
      | permissions                                       |
      | no permissions claim                              |
      | each storage permission except "storage:download" |

  @e2e @critical @security
  Scenario: [500.10] Keep the operator session out of project files, configuration and log lines
    Given bucket "invoices" of tenant "org_1" contains "report.bin"
    And the authorized operator session contains "operator-session-fixture"
    When a user of tenant "org_1" with each storage permission creates a file link on "/mcp" with that session
    And that user calls create_file_link on the same process without the header "X-Apso-Operator-Token"
    Then the second tool result is an error with status 401 and contains no link
    And the platform fixture has received 1 link request
    When the platform fixture revokes the operator and the user calls create_file_link again with that session
    Then the tool result is an error and contains no link
    And the platform fixture has received 2 link requests
    And no project file, service environment value or log line contains "operator-session-fixture"
    And no log line contains the link, the user token, the signing key or an application token

  @e2e @critical @security
  Scenario: [500.11] Keep the operator session out of route handler requests
    Given entity "Project" has mcp true
    And bucket "invoices" of tenant "org_1" contains "report.bin"
    And the authorized operator session contains "operator-session-fixture"
    When a user of tenant "org_1" with each storage permission sends one JSON-RPC batch on "/mcp" with list_projects and create_file_link for "report.bin" and that session
    Then the list_projects result is not an error
    And the create_file_link result contains the link that the platform fixture issued
    When a caller with the service API key and that session in the header "X-Apso-Operator-Token" calls list_projects on "/mcp/internal"
    Then the tool result is not an error
    When a caller with the service API key and that session in the header "Authorization" calls list_projects on "/mcp/internal"
    Then the tool result is not an error
    When the service starts again without APSO_STORAGE_CONFIG
    And the user calls list_projects on "/mcp" with that session
    Then the tool result is not an error
    When a caller with the service API key and that session in the headers "X-Apso-Operator-Token" and "Authorization" calls list_projects on "/mcp/internal"
    Then the tool result is not an error
    And no middleware or route handler receives a "GET /Projects" request with a header that contains "operator-session-fixture"

  @api @regression @positive
  Scenario: [500.12] Pin "@apso/mcp" to "^0.7.0" in a generated service with storage
    Given an existing project declares "@apso/mcp" at "0.6.0" and has a bootstrap with one mountMcp call
    When I run "apso generate --language typescript --skip-format"
    Then package.json declares "@apso/mcp" at "^0.7.0"
    And the bootstrap file contains one mountMcp call
    And the output tells the user to run "npm install"

  @e2e @regression @edge-case
  Scenario: [500.13] Give no storage tool to a service with two buckets
    Given .apsorc declares buckets "invoices" and "avatars"
    And entity "Project" has mcp true
    And the platform fixture authorizes the operator session
    When I run "apso generate --language typescript --skip-format"
    Then the output says that hosted storage tools need exactly one bucket
    When the generated service starts
    And a user of tenant "org_1" lists the tools on "/mcp" with the header "X-Apso-Operator-Token"
    Then the tool list contains "list_projects" and no storage tool

  @api @regression @edge-case
  Scenario Outline: [500.14] Preserve generated services without storage
    Given a project .apsorc has <storage>
    And the generated files and package.json of the base commit are recorded
    When I run "apso generate --language typescript --skip-format"
    Then each generated file and package.json is equal to the recorded output
    And no generated file contains "x-apso-operator-token"

    Examples:
      | storage                |
      | no storage property    |
      | an empty buckets array |

  @e2e @regression @positive
  Scenario: [500.15] Create a file link for an older file version
    Given bucket "invoices" of tenant "org_1" contains "report.bin" at an older version and a current version
    And the platform fixture authorizes the operator session
    When a user of tenant "org_1" with each storage permission calls create_file_link on "/mcp" for the older version with the operator session
    Then the link request body has the older version
    When a client with no credential fetches the link
    Then the response body has the bytes of the older version

  @e2e @critical @security
  Scenario Outline: [500.16] Require only the download scope when auth.scopes is true
    Given the auth block has scopes true
    And bucket "invoices" of tenant "org_1" contains "report.bin"
    And the platform fixture authorizes the operator session
    And a user token for tenant "org_1" has <permissions> and scope claim "<scope>"
    When that user calls create_file_link for "report.bin" on "/mcp" with the operator session
    Then <result>

    Examples:
      | permissions                              | scope                   | result                                                                              |
      | "storage:download" in permissions        | openid                  | the tool result has status 403 and the platform fixture receives no storage request |
      | no permissions claim                     | openid storage:download | the tool result contains the link that the platform fixture issued                  |
      | "storage:download" in permissions        | openid storage:download | the tool result contains the link that the platform fixture issued                  |

  @e2e @critical @security
  Scenario Outline: [500.17] Refuse an operator session without a verified user
    Given the platform fixture authorizes the operator session
    When a caller with <credential> and the operator session in the header "X-Apso-Operator-Token" lists the tools on "/mcp"
    Then the response status is 401
    When that caller sends a create_file_link call for "report.bin" to "/mcp" with the same headers
    Then the response status is 401
    And the platform fixture receives no storage request

    Examples:
      | credential                     |
      | no user token                  |
      | a user token that is not valid |
      | only the service API key       |
      | only a gateway service token   |
