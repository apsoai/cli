@issue-512
Feature: Storage policies in generated TypeScript services
  As the owner of a generated TypeScript service with storage
  I want the file tools to obey the storage policies in .apsorc
  So that a user can use only the files that my policies permit

  Background:
    Given .apsorc declares bucket "invoices" with public false and versioning true
    And the .apsorc has language "typescript" and a "jwt" auth block that maps a tenant claim
    And a local platform fixture has workspace "10", service "20" and environment "staging"
    And the platform fixture has bucket "invoices" for tenant "default" only
    And APSO_STORAGE_CONFIG has the fixture address, those IDs and the bucket UUID
    And APSO_STORAGE_SIGNING_KEY has the ES256 private key that the fixture trusts
    And user A has a token with sub "user_a" and claim "org_id" with value "org_1"
    And user B has a token with sub "user_b" and claim "org_id" with value "org_1"
    And user C has a token with sub "user_c" and claim "org_id" with value "org_2"

  @e2e @smoke @security @negative
  Scenario Outline: [512.1] Refuse each file tool for a bucket with no policy
    Given bucket "invoices" has no policies property
    And bucket "invoices" of tenant "default" contains "report.bin"
    When user A calls <tool> on "/mcp"
    Then the tool result is an error with status 403
    And the error says "No storage policy of this bucket permits the operation"
    And the platform fixture receives no storage request

    Examples:
      | tool          |
      | upload_file   |
      | list_files    |
      | download_file |
      | delete_file   |

  @api @regression @edge-case @security
  Scenario: [512.2] Generate the same refusal for an empty policies list
    Given one fixture has bucket "invoices" with no policies property
    And one fixture has bucket "invoices" with an empty policies list
    When I run "apso generate --language typescript --skip-format" on each fixture
    Then "src/autogen/guards/storage.ts" is equal in the two fixtures
    And "src/autogen/guards/storage.ts" has an empty policy list

  @e2e @smoke @positive
  Scenario: [512.3] Permit each file tool with a policy for any signed-in user
    Given bucket "invoices" has one policy with operations "upload", "list", "download" and "remove"
    And the condition of that policy has type "signed-in"
    When user A calls upload_file on "/mcp" with name "report.bin" and bytes 00 FF 10
    Then the tool result is not an error
    When user C calls list_files on "/mcp"
    Then the tool result contains "report.bin" with a versionId
    When user C calls download_file on "/mcp" with name "report.bin"
    Then the tool result contains the bytes 00 FF 10
    When user C calls delete_file on "/mcp" with name "report.bin"
    Then the tool result is not an error
    And the platform fixture has no file

  @e2e @critical @security @negative
  Scenario: [512.4] Refuse an operation that no policy of the bucket names
    Given bucket "invoices" has one policy with operations "list" and "download"
    And the condition of that policy has type "signed-in"
    And bucket "invoices" of tenant "default" contains "report.bin"
    When user A calls upload_file on "/mcp" with name "report.bin" and bytes 00 FF 10
    Then the tool result is an error with status 403
    When user A calls delete_file on "/mcp" with name "report.bin"
    Then the tool result is an error with status 403
    And the platform fixture receives no storage request
    When user A calls download_file on "/mcp" with name "report.bin"
    Then the tool result is not an error

  @e2e @critical @positive
  Scenario: [512.5] Permit user A to use its own folder with a folder policy on "sub"
    Given bucket "invoices" has one policy with operations "upload", "list", "download" and "remove"
    And the condition of that policy has type "folder" and claim "sub"
    When user A calls upload_file on "/mcp" with name "user_a/report.bin" and bytes 00 FF 10
    Then the tool result is not an error
    When user A calls list_files on "/mcp"
    Then the tool result contains "user_a/report.bin" with a versionId
    When user A calls download_file on "/mcp" with name "user_a/report.bin"
    Then the tool result contains the bytes 00 FF 10
    When user A calls delete_file on "/mcp" with name "user_a/report.bin"
    Then the tool result is not an error
    And the platform fixture has no file

  @e2e @critical @security @negative
  Scenario Outline: [512.6] Refuse user A for a file in the folder of user B
    Given bucket "invoices" has one policy with operations "upload", "list", "download" and "remove"
    And the condition of that policy has type "folder" and claim "sub"
    And bucket "invoices" of tenant "default" contains "user_b/report.bin"
    When user A calls <tool> on "/mcp" with name "user_b/report.bin"
    Then the tool result is an error with status 403
    And the error does not contain "user_a" or "user_b"
    And the platform fixture receives no storage request
    And the platform fixture has only the initial version of "user_b/report.bin"

    Examples:
      | tool          |
      | upload_file   |
      | download_file |
      | delete_file   |

  @e2e @critical @security @edge-case
  Scenario Outline: [512.7] Refuse a file name that is not in the folder of the user
    Given bucket "invoices" has one policy with operations "upload", "download" and "remove"
    And the condition of that policy has type "folder" and claim "sub"
    When user A calls each of upload_file, download_file and delete_file on "/mcp" with name "<name>"
    Then each tool result is an error with status 403
    And the platform fixture receives no storage request

    Examples:
      | name                     |
      | user_a/../user_b/x       |
      | user_a/./x               |
      | ../user_a/x              |
      | /x                       |
      | /user_a/x                |
      | user_a                   |
      | user_ab/x                |
      | USER_A/x                 |

  @e2e @critical @security @edge-case
  Scenario Outline: [512.8] Refuse a folder policy call when the claim has no valid value
    Given bucket "invoices" has one policy with operations "upload" and "list"
    And the condition of that policy has type "folder" and claim "org_id"
    And a user token has <value> as claim "org_id"
    When an MCP client calls each of upload_file and list_files on "/mcp" with that token
    Then each tool result is an error with status 403
    And the platform fixture receives no storage request

    Examples:
      | value              |
      | no value           |
      | the empty text     |
      | the number 7       |
      | the list ["org_1"] |
      | the text "."       |
      | the text ".."      |
      | the text "a/b"     |
      | the text "a\\b"    |
      | the text "a%b"     |
      | U+0085             |
      | a lone surrogate   |

  @e2e @critical @positive @security
  Scenario: [512.9] Limit list_files to the folder of the user
    Given bucket "invoices" has one policy with operation "list"
    And the condition of that policy has type "folder" and claim "sub"
    And bucket "invoices" of tenant "default" contains "user_a/a.txt", "user_a/sub/e.txt", "user_b/b.txt", "user_ab/c.txt" and "x/user_a/d.txt"
    When user A calls list_files on "/mcp"
    Then the tool result contains only the files "user_a/a.txt" and "user_a/sub/e.txt"
    When user A calls list_files on "/mcp" with prefix "user_a/sub"
    Then the tool result contains only the file "user_a/sub/e.txt"
    When user A calls list_files on "/mcp" with prefix "user_b"
    Then the tool result is an error with status 403
    When user A calls list_files on "/mcp" with prefix "user_ab"
    Then the tool result is an error with status 403

  @e2e @critical @positive
  Scenario: [512.10] Share one folder between two users of one organization
    Given bucket "invoices" has one policy with operations "upload", "list" and "download"
    And the condition of that policy has type "folder" and claim "org_id"
    When user A calls upload_file on "/mcp" with name "org_1/report.bin" and bytes 00 FF 10
    Then the tool result is not an error
    When user B calls list_files on "/mcp"
    Then the tool result contains "org_1/report.bin" with a versionId
    When user B calls download_file on "/mcp" with name "org_1/report.bin"
    Then the tool result contains the bytes 00 FF 10

  @e2e @critical @security @negative
  Scenario: [512.11] Refuse a user of another organization for the folder of an organization
    Given bucket "invoices" has one policy with operations "upload", "list" and "download"
    And the condition of that policy has type "folder" and claim "org_id"
    And bucket "invoices" of tenant "default" contains "org_1/report.bin"
    When user C calls download_file on "/mcp" with name "org_1/report.bin"
    Then the tool result is an error with status 403
    When user C calls upload_file on "/mcp" with name "org_1/report.bin" and bytes 00 FF 10
    Then the tool result is an error with status 403
    And the platform fixture receives no storage request
    When user C calls list_files on "/mcp"
    Then the tool result has no file

  @e2e @critical @positive @edge-case
  Scenario Outline: [512.12] Use tenant "default" for each tenant claim
    Given bucket "invoices" has one policy with operation "list"
    And the condition of that policy has type "signed-in"
    And a user token has <value> as its tenant claim
    When an MCP client calls list_files on "/mcp" with that token
    Then the tool result is not an error
    And each storage request path contains "/tenants/default/"
    And each application token has tenantId "default"

    Examples:
      | value            |
      | the text "org_1" |
      | the text "a/b"   |
      | the number 7     |
      | no value         |

  @e2e @regression @positive @edge-case
  Scenario Outline: [512.13] Read the policy claim by the claim name rules of the sign-in provider
    Given bucket "invoices" has one policy with operation "upload"
    And the condition of that policy has type "folder" and claim "<claim>"
    And a user token has the payload <payload>
    When an MCP client calls upload_file on "/mcp" with that token and name "org_1/report.bin"
    Then the tool result is not an error

    Examples:
      | claim                      | payload                                  |
      | app_metadata.org_id        | {"app_metadata":{"org_id":"org_1"}}      |
      | https://example.com/org_id | {"https://example.com/org_id":"org_1"}   |

  @e2e @critical @security @edge-case
  Scenario: [512.14] Permit a call when one of the policies permits it
    Given bucket "invoices" has a "signed-in" policy with operations "list" and "download"
    And bucket "invoices" has a "folder" policy on claim "sub" with operations "list" and "upload"
    And bucket "invoices" of tenant "default" contains "user_a/a.txt" and "user_b/b.txt"
    When user A calls list_files on "/mcp"
    Then the tool result contains "user_a/a.txt" and "user_b/b.txt" with a versionId for each file
    When user A calls download_file on "/mcp" with name "user_b/b.txt"
    Then the tool result is not an error
    When user A calls upload_file on "/mcp" with name "user_b/b.txt" and bytes 00 FF 10
    Then the tool result is an error with status 403

  @e2e @regression @edge-case @security
  Scenario: [512.15] List one folder when two folder policies permit list
    Given the first policy of bucket "invoices" is a "folder" policy on claim "org_id" with operation "list"
    And the second policy of bucket "invoices" is a "folder" policy on claim "sub" with operation "list"
    And bucket "invoices" of tenant "default" contains "user_a/a.txt", "org_1/b.txt" and "org_2/c.txt"
    When I run "apso generate --language typescript --skip-format"
    Then the command succeeds
    And the output says that list_files uses the first folder policy with a valid claim
    When I run "apso schema validate --local"
    Then the output contains the same warning
    When the generated service starts
    And user A calls list_files on "/mcp"
    Then the tool result contains only the file "org_1/b.txt"
    When a user with sub "user_a" and no claim "org_id" calls list_files on "/mcp"
    Then the tool result contains only the file "user_a/a.txt"

  @e2e @critical @security @negative
  Scenario: [512.16] Require the OAuth scope and the policy when auth.scopes is true
    Given the auth block has scopes true
    And bucket "invoices" has one policy with operation "list"
    And the condition of that policy has type "signed-in"
    When an MCP client calls list_files on "/mcp" with scope "openid" in the token
    Then the tool result is an error with status 403
    When an MCP client calls download_file on "/mcp" with scope "openid storage:download" in the token
    Then the tool result is an error with status 403
    And the platform fixture receives no storage request
    When an MCP client calls list_files on "/mcp" with scope "openid storage:list" in the token
    Then the tool result is not an error

  @e2e @regression @positive
  Scenario: [512.17] Keep create_file_link available to an operator
    Given bucket "invoices" has no policies property
    And bucket "invoices" of tenant "default" contains "report.bin"
    And the platform fixture authorizes the operator session
    When user A calls create_file_link for "report.bin" on "/mcp" with the operator session in the header "X-Apso-Operator-Token"
    Then the tool result contains the link that the platform fixture issued
    And the link request path contains "/tenants/default/"
    When user A calls create_file_link for "report.bin" on "/mcp" without that header
    Then the tool result is an error with status 401

  @e2e @regression @negative @security
  Scenario: [512.18] Return 401 for a request with no token
    Given bucket "invoices" has one policy with operation "list"
    And the condition of that policy has type "signed-in"
    When a caller with no token calls list_files on "/mcp"
    Then the response status is 401
    And the platform fixture receives no storage request

  @e2e @regression @security @negative
  Scenario Outline: [512.19] Refuse a file tool call from a service API key
    Given bucket "invoices" has one policy with operations "upload", "list", "download" and "remove"
    And the condition of that policy has type "signed-in"
    When a caller with only the service API key calls <tool> on "/mcp/internal"
    Then the tool result is an error with status 403
    And the platform fixture receives no storage request

    Examples:
      | tool          |
      | upload_file   |
      | list_files    |
      | download_file |
      | delete_file   |

  @api @regression @positive
  Scenario: [512.20] Generate a TypeScript storage service with "@apso/mcp" "^0.8.0" and no tenant claim warning
    Given the auth block maps no tenant claim
    And an existing project declares "@apso/mcp" at "^0.7.0"
    When I run "apso generate --language typescript --skip-format"
    Then the command succeeds
    And package.json declares "@apso/mcp" at "^0.8.0"
    And the output does not contain "maps no tenant claim"
    When I run "apso schema validate --local"
    Then the command succeeds
    And the output does not contain "maps no tenant claim"

  @e2e @critical @positive @security
  Scenario: [512.21] Prove the storage rules with the access suite
    Given bucket "invoices" has a "signed-in" policy with operation "download"
    And bucket "invoices" has a "folder" policy on claim "sub" with operations "upload" and "list"
    When the access suite of "apso test access" runs against the generated service
    Then rules "R36", "R37" and "R38" each have the result "pass"
    When the suite runs against the same service without the access hook in "src/autogen/guards/storage.ts"
    Then rules "R36" and "R38" each have the result "FAIL"

  @api @regression @positive
  Scenario: [512.22] Mark the storage policy rules as enforced for TypeScript only
    When the access suite reads src/lib/access/rules.json
    Then rules "R36", "R37" and "R38" have status "enforced" for "typescript"
    And each of these rules has status "pending" for "python" and "go"

  @e2e @regression @positive @security
  Scenario: [512.23] Permit the folder of each folder policy that names the operation
    Given bucket "invoices" has a "folder" policy on claim "org_id" with operations "upload" and "download"
    And bucket "invoices" has a "folder" policy on claim "sub" with operations "upload" and "download"
    When user A calls upload_file on "/mcp" with name "org_1/report.bin" and bytes 00 FF 10
    Then the tool result is not an error
    When user A calls upload_file on "/mcp" with name "user_a/report.bin" and bytes 00 FF 10
    Then the tool result is not an error
    When user A calls upload_file on "/mcp" with name "org_2/report.bin" and bytes 00 FF 10
    Then the tool result is an error with status 403
