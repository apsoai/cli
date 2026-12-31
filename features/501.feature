@issue-501
Feature: One storage access rule for generated TypeScript, Python and Go services
  As a signed-in user of a generated TypeScript service with storage
  I want to use the storage tools with my usual sign-in token
  So that the service owner does not change the token configuration of the sign-in provider

  Background:
    Given .apsorc declares bucket "invoices" with public false and versioning true
    And the .apsorc has language "typescript" and a "jwt" auth block that maps a tenant claim
    And a local platform fixture has workspace "10", service "20" and environment "staging"
    And APSO_STORAGE_CONFIG has the fixture address, those IDs and the bucket UUID
    And APSO_STORAGE_SIGNING_KEY has the ES256 private key that the fixture trusts
    And a plain user token has tenant "default", no permissions claim and no scope claim

  @e2e @smoke @positive
  Scenario: [501.1] Upload, list and download a file with a plain user token
    When an MCP client calls upload_file on "/mcp" with the plain user token, name "report.bin" and bytes 00 FF 10
    Then the tool result is not an error
    And the platform fixture stores "report.bin" with bytes 00 FF 10 in bucket "invoices" of tenant "default"
    When the MCP client calls list_files with the same token
    Then the tool result contains "report.bin" with a versionId
    When the MCP client calls download_file with name "report.bin" and the same token
    Then the tool result contains the bytes 00 FF 10

  @e2e @critical @positive
  Scenario: [501.2] Delete one file version with a plain user token
    Given bucket "invoices" of tenant "default" contains "report.bin" at two versions
    And a plain token for a second user has tenant "default" and a different sub
    When an MCP client calls delete_file for "report.bin" with the older version and the token of the second user
    Then the tool result is not an error
    And the platform fixture has only the current version of "report.bin"

  @e2e @critical @positive
  Scenario: [501.3] Pass the storage validation script with a plain user token
    Given "APSO_STORAGE_VALIDATE_URL" is the "/mcp" address of the TypeScript service
    And "APSO_STORAGE_VALIDATE_TOKEN" is the plain user token
    And "APSO_STORAGE_VALIDATE_BUCKET" is unset
    And "CI" is unset
    When I run "node scripts/storage-validate.mjs"
    Then the command exits with code 0
    And the output contains "Production validation: pass"
    And the output shows "pass" for each of the 4 steps
    And the platform fixture has no file

  @e2e @critical @security
  Scenario Outline: [501.4] Refuse a user token that has no tenant
    Given a user token has no tenant claim and no permissions claim
    When an MCP client calls <tool> on "/mcp" with that token
    Then the tool result is an error with status 403
    And the platform fixture receives no storage request

    Examples:
      | tool          |
      | upload_file   |
      | list_files    |
      | download_file |
      | delete_file   |

  @e2e @critical @security
  Scenario Outline: [501.5] Refuse a file tool call from a service API key
    When a caller with only the service API key calls <tool> on "/mcp/internal"
    Then the tool result is an error with status 403
    And the platform fixture receives no storage request

    Examples:
      | tool          |
      | upload_file   |
      | list_files    |
      | download_file |
      | delete_file   |

  @e2e @critical @negative @security
  Scenario Outline: [501.6] Return the refusal when the platform denies the storage grant
    Given bucket "invoices" of tenant "default" contains "report.bin"
    And the platform fixture answers each storage request with status 403
    When an MCP client calls <tool> on "/mcp" with the plain user token
    Then the tool result is an error with status 403
    And the platform fixture receives 1 or more storage requests
    And the platform fixture has only the initial version of "report.bin"

    Examples:
      | tool          |
      | upload_file   |
      | list_files    |
      | download_file |
      | delete_file   |

  @e2e @critical @security @edge-case
  Scenario: [501.7] Require only the OAuth scope when auth.scopes is true
    Given the auth block has scopes true
    And a user token for tenant "default" has no permissions claim
    When an MCP client calls list_files on "/mcp" with scope "openid" in that token
    Then the tool result is an error with status 403
    And the platform fixture receives no storage request
    When an MCP client calls list_files on "/mcp" with scope "openid storage:list" in that token
    Then the tool result is not an error

  @api @regression @positive
  Scenario: [501.8] Give no warning when the sign-in provider maps no permissions claim
    Given the auth block maps a tenant claim and no permissions claim
    When I run "apso generate --language typescript --skip-format"
    Then the command succeeds
    And the output does not contain "auth.claims.permissions"
    When I run "apso schema validate --local"
    Then the command succeeds
    And the output does not contain "auth.claims.permissions"

  @api @regression @positive
  Scenario: [501.9] State the necessary claims in the upgrade guide
    When I read "docs/hosted-storage-upgrade.md"
    Then a table has one row for each of "upload_file", "list_files", "download_file" and "delete_file"
    And each row states that the tool needs no "storage:" permission in TypeScript, Python or Go
    And the guide states that TypeScript and Python need a tenant claim
    And the guide states that Go needs a tenant claim when an entity has scopeBy
    And the guide states that a "storage:" name in the permissions claim has no effect
    And the guide states that each user of a tenant can delete all files of that tenant
    And each row names the "storage:" scopes that the tool needs when auth.scopes is true in TypeScript
    And the guide states that the TypeScript tools take no "bucket" argument
    And the guide states that a new TypeScript project with no ".apso/autogen.lock" can need "apso generate --adopt"

  @e2e @regression @edge-case
  Scenario: [501.10] Ignore a partial list of storage permissions
    Given a user token for tenant "default" has permission "storage:list"
    When an MCP client calls upload_file on "/mcp" with that token, name "report.bin" and bytes 00 FF 10
    Then the tool result is not an error
    And the platform fixture stores "report.bin" with bytes 00 FF 10 in bucket "invoices" of tenant "default"

  @e2e @critical @security @negative
  Scenario Outline: [501.11] Refuse a token that does not have each necessary OAuth scope
    Given the auth block has scopes true
    And bucket "invoices" of tenant "default" contains "report.bin"
    And a user token for tenant "default" has each storage permission and <scope>
    When an MCP client calls <tool> on "/mcp" with that token
    Then the tool result is an error with status 403
    And the platform fixture receives no storage request

    Examples:
      | tool        | scope                        |
      | list_files  | no scope claim               |
      | upload_file | the scope "storage:upload"   |
      | upload_file | the scope "storage:write"    |
      | delete_file | the scope "storage:list"     |
