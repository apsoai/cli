@issue-520
Feature: List files across all permitted folders in TypeScript services
  As the owner of a generated TypeScript service with storage
  I want list_files to return files from all permitted folder policies
  So that callers see every file that their policies permit and no other file

  Background:
    Given .apsorc declares bucket "invoices" with public false and versioning true
    And the .apsorc has language "typescript" and a "jwt" auth block that maps a tenant claim

  @e2e @smoke @positive @security
  Scenario: [520.1] List only files from all permitted folders when two folder policies permit list
    Given the first policy of bucket "invoices" is a "folder" policy on claim "org_id" with operation "list"
    And the second policy of bucket "invoices" is a "folder" policy on claim "sub" with operation "list"
    And a local platform fixture has workspace "10", service "20" and environment "staging"
    And the platform fixture has bucket "invoices" for tenant "default" only
    And APSO_STORAGE_CONFIG has the fixture address, those IDs and the bucket UUID
    And APSO_STORAGE_SIGNING_KEY has the ES256 private key that the fixture trusts
    And bucket "invoices" of tenant "default" contains "org_1/b.txt", "user_a/a.txt", "user_b/d.txt", "org_2/c.txt", "org_1x/f.txt", "user_ab/e.txt" and "root.txt"
    When the generated service starts
    And user A with sub "user_a" and claim "org_id" equal to "org_1" calls list_files on "/mcp"
    Then the tool result contains only "org_1/b.txt" and "user_a/a.txt" with a versionId for each file
    When user B with sub "user_b" and claim "org_id" equal to "org_1" calls list_files on "/mcp"
    Then the tool result contains only "org_1/b.txt" and "user_b/d.txt" with a versionId for each file

  @e2e @critical @negative @security
  Scenario: [520.2] Refuse list_files when no folder policy claim is valid
    Given the first policy of bucket "invoices" is a "folder" policy on claim "org_id" with operation "list"
    And the second policy of bucket "invoices" is a "folder" policy on claim "alt_id" with operation "list"
    And a local platform fixture has workspace "10", service "20" and environment "staging"
    And the platform fixture has bucket "invoices" for tenant "default" only
    And APSO_STORAGE_CONFIG has the fixture address, those IDs and the bucket UUID
    And APSO_STORAGE_SIGNING_KEY has the ES256 private key that the fixture trusts
    And bucket "invoices" of tenant "default" contains "org_1/b.txt" and "user_a/a.txt"
    When the generated service starts
    And a user with sub "user_a", claim "org_id" equal to "a/b" and claim "alt_id" absent calls list_files on "/mcp"
    Then the tool result is an error with status 403
    And the error says "No folder policy of this bucket permits this call"
    And the platform fixture receives no storage request

  @e2e @critical @negative @security
  Scenario: [520.3] Refuse list_files when the caller prefix is outside all permitted folders
    Given the first policy of bucket "invoices" is a "folder" policy on claim "org_id" with operation "list"
    And the second policy of bucket "invoices" is a "folder" policy on claim "sub" with operation "list"
    And a local platform fixture has workspace "10", service "20" and environment "staging"
    And the platform fixture has bucket "invoices" for tenant "default" only
    And APSO_STORAGE_CONFIG has the fixture address, those IDs and the bucket UUID
    And APSO_STORAGE_SIGNING_KEY has the ES256 private key that the fixture trusts
    And bucket "invoices" of tenant "default" contains "org_1/b.txt", "user_a/a.txt", "org_2/c.txt", "org_1x/f.txt" and "user_ab/e.txt"
    When the generated service starts
    And user A with sub "user_a" and claim "org_id" equal to "org_1" calls list_files on "/mcp" with prefix "org_2"
    Then the tool result is an error with status 403
    And the error says "prefix must be in one of the folders"
    And the platform fixture receives no storage request
    When user A with sub "user_a" and claim "org_id" equal to "org_1" calls list_files on "/mcp" with prefix "org_1x"
    Then the tool result is an error with status 403
    And the error says "prefix must be in one of the folders"
    And the platform fixture receives no storage request
    When user A with sub "user_a" and claim "org_id" equal to "org_1" calls list_files on "/mcp" with prefix "user_ab"
    Then the tool result is an error with status 403
    And the error says "prefix must be in one of the folders"
    And the platform fixture receives no storage request

  @e2e @regression @edge-case @security
  Scenario Outline: [520.4] List only the valid folder when one of two folder policy claims is absent
    Given the first policy of bucket "invoices" is a "folder" policy on claim "org_id" with operation "list"
    And the second policy of bucket "invoices" is a "folder" policy on claim "<second_claim>" with operation "list"
    And a local platform fixture has workspace "10", service "20" and environment "staging"
    And the platform fixture has bucket "invoices" for tenant "default" only
    And APSO_STORAGE_CONFIG has the fixture address, those IDs and the bucket UUID
    And APSO_STORAGE_SIGNING_KEY has the ES256 private key that the fixture trusts
    And bucket "invoices" of tenant "default" contains "org_1/b.txt", "user_a/a.txt" and "org_2/c.txt"
    When the generated service starts
    And a user with sub "user_a" and <claims> calls list_files on "/mcp"
    Then the tool result contains only the file "<expected>"

    Examples:
      | second_claim | claims                                            | expected     |
      | sub          | no claim "org_id"                                 | user_a/a.txt |
      | alt_id       | claim "org_id" equal to "org_1" and no "alt_id"   | org_1/b.txt  |

  @api @regression @edge-case @security
  Scenario Outline: [520.5] Return each permitted folder once in policy order from the access hook
    Given the first policy of bucket "invoices" is a "folder" policy on claim "<first_claim>" with operation "list"
    And the second policy of bucket "invoices" is a "folder" policy on claim "<second_claim>" with operation "list"
    And APSO_STORAGE_CONFIG has a valid fixture address, workspace "10", service "20", environment "staging" and the bucket UUID
    And APSO_STORAGE_SIGNING_KEY has a valid ES256 private key
    And the installed "@apso/mcp" version is "0.8.1"
    When I invoke McpStorageProvider access for operation "list" with sub "<sub_value>" and claim "org_id" equal to "<org_value>"
    Then the access decision equals <expected>

    Examples:
      | first_claim | second_claim | sub_value | org_value | expected                                             |
      | org_id      | sub          | same      | same      | { "allow": true, "prefix": "same/" }                 |
      | sub         | sub          | same      | org_1     | { "allow": true, "prefix": "same/" }                 |
      | org_id      | sub          | user_a    | org_1     | { "allow": true, "prefixes": ["org_1/", "user_a/"] } |

  @e2e @regression @edge-case @security
  Scenario: [520.6] List all bucket files when a signed-in policy also permits list
    Given bucket "invoices" has "folder" policies on claims "org_id" and "sub" with operation "list"
    And bucket "invoices" has a "signed-in" policy with operation "list" after the folder policies
    And a local platform fixture has workspace "10", service "20" and environment "staging"
    And the platform fixture has bucket "invoices" for tenant "default" only
    And APSO_STORAGE_CONFIG has the fixture address, those IDs and the bucket UUID
    And APSO_STORAGE_SIGNING_KEY has the ES256 private key that the fixture trusts
    And bucket "invoices" of tenant "default" contains "org_1/b.txt", "user_a/a.txt", "org_2/c.txt" and "root.txt"
    When the generated service starts
    And user A with sub "user_a" and claim "org_id" equal to "org_1" calls list_files on "/mcp"
    Then the tool result contains "org_1/b.txt", "user_a/a.txt", "org_2/c.txt" and "root.txt" with a versionId for each file

  @api @critical @positive
  Scenario Outline: [520.7] Generate a TypeScript storage service with @apso/mcp ^0.8.1 and no first-folder warning
    Given an old project declares "@apso/mcp" at "<declared>" and has a bootstrap with one mountMcp call
    And the first policy of bucket "invoices" is a "folder" policy on claim "org_id" with operation "list"
    And the second policy of bucket "invoices" is a "folder" policy on claim "sub" with operation "list"
    When I run "apso generate --language typescript --skip-format"
    Then the command succeeds
    And package.json declares "@apso/mcp" at "<expected>"
    And the output does not contain "list_files uses the first folder policy with a valid claim"
    And the output <install_hint> "Run npm install"
    When I run "apso schema validate --local"
    Then the command succeeds
    And the output does not contain "list_files uses the first folder policy with a valid claim"

    Examples:
      | declared | expected | install_hint     |
      | ^0.8.0   | ^0.8.1   | contains         |
      | 0.8.0    | ^0.8.1   | contains         |
      | ^0.9.0   | ^0.9.0   | does not contain |

  @e2e @regression @edge-case @security
  Scenario: [520.8] Apply caller filter locally without sending it to the platform for multiple folders
    Given the first policy of bucket "invoices" is a "folder" policy on claim "org_id" with operation "list"
    And the second policy of bucket "invoices" is a "folder" policy on claim "sub" with operation "list"
    And a local platform fixture has workspace "10", service "20" and environment "staging"
    And the platform fixture has bucket "invoices" for tenant "default" only
    And APSO_STORAGE_CONFIG has the fixture address, those IDs and the bucket UUID
    And APSO_STORAGE_SIGNING_KEY has the ES256 private key that the fixture trusts
    And bucket "invoices" of tenant "default" contains "org_1/secret.txt", "user_a/other.txt" and "org_2/secret.txt"
    When the generated service starts
    And user A with sub "user_a" and claim "org_id" equal to "org_1" calls list_files on "/mcp" with filter "secret"
    Then the tool result contains only the file "org_1/secret.txt"
    And the platform fixture GET "/objects" request has no "filter" query parameter

  @api @critical @negative @security
  Scenario: [520.9] Fail closed for multi-folder list_files when installed @apso/mcp is below 0.8.1
    Given the first policy of bucket "invoices" is a "folder" policy on claim "org_id" with operation "list"
    And the second policy of bucket "invoices" is a "folder" policy on claim "sub" with operation "list"
    And APSO_STORAGE_CONFIG has a valid fixture address, workspace "10", service "20", environment "staging" and the bucket UUID
    And APSO_STORAGE_SIGNING_KEY has a valid ES256 private key
    And the installed "@apso/mcp" version is "0.8.0"
    When I invoke McpStorageProvider access for operation "list" with sub "user_a" and claim "org_id" equal to "org_1"
    Then the access decision equals { "allow": false, "message": "Multiple folder list policies require @apso/mcp 0.8.1 or later" }
    When I invoke McpStorageProvider access for operation "list" with sub "user_a" and no claim "org_id"
    Then the access decision equals { "allow": true, "prefix": "user_a/" }

  @e2e @regression @positive @security
  Scenario: [520.10] List only files inside a permitted caller prefix when two folder policies permit list
    Given the first policy of bucket "invoices" is a "folder" policy on claim "org_id" with operation "list"
    And the second policy of bucket "invoices" is a "folder" policy on claim "sub" with operation "list"
    And a local platform fixture has workspace "10", service "20" and environment "staging"
    And the platform fixture has bucket "invoices" for tenant "default" only
    And APSO_STORAGE_CONFIG has the fixture address, those IDs and the bucket UUID
    And APSO_STORAGE_SIGNING_KEY has the ES256 private key that the fixture trusts
    And bucket "invoices" of tenant "default" contains "org_1/b.txt", "org_1/sub/g.txt", "org_1x/f.txt" and "user_a/a.txt"
    When the generated service starts
    And user A with sub "user_a" and claim "org_id" equal to "org_1" calls list_files on "/mcp" with prefix "org_1"
    Then the tool result contains only "org_1/b.txt" and "org_1/sub/g.txt" with a versionId for each file
    When user A with sub "user_a" and claim "org_id" equal to "org_1" calls list_files on "/mcp" with prefix "org_1/sub"
    Then the tool result contains only the file "org_1/sub/g.txt"

  @e2e @regression @positive @security
  Scenario: [520.11] Keep single-folder list_files using prefix when one folder policy permits list
    Given bucket "invoices" has one "folder" policy on claim "sub" with operation "list"
    And a local platform fixture has workspace "10", service "20" and environment "staging"
    And the platform fixture has bucket "invoices" for tenant "default" only
    And APSO_STORAGE_CONFIG has the fixture address, those IDs and the bucket UUID
    And APSO_STORAGE_SIGNING_KEY has the ES256 private key that the fixture trusts
    And bucket "invoices" of tenant "default" contains "user_a/a.txt", "user_ab/b.txt" and "org_1/c.txt"
    When the generated service starts
    And user A with sub "user_a" and claim "org_id" equal to "org_1" calls list_files on "/mcp"
    Then the tool result contains only the file "user_a/a.txt"
    And the platform fixture GET "/objects" request has query parameter "filter" equal to "user_a/"
