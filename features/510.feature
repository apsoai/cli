@issue-510
Feature: Storage policies in generated Go services
  As a project author
  I want the generated Go service to enforce the storage policies of .apsorc
  So that each signed-in user gets only the files that my rules permit

  Background:
    Given a Go service generated with a "jwt" auth block is running
    And .apsorc declares these storage buckets:
      | bucket   | policies                                                                             |
      | invoices | "signed-in" with "upload", "list", "download" and "remove"                           |
      | locked   | none                                                                                 |
      | reports  | "signed-in" with "upload" and "list"                                                 |
      | home     | "folder" on claim "sub" with all four operations                                     |
      | shared   | "folder" on claim "app_metadata.org_id" with all four operations                     |
      | mixed    | "folder" on "sub" with "list", and "folder" on "app_metadata.org_id" with "list"     |
      | open     | "folder" on "sub" with "list" and "download", and "signed-in" with "list" and "download" |
    And a storage API stub verifies the application token and the tenant of each request
    And the stub binds each bucket to tenant "default"
    And "user_a" and "user_c" are signed-in users with the claim "app_metadata.org_id" equal to "org_1"
    And "user_b" is a signed-in user with the claim "app_metadata.org_id" equal to "org_2"

  @e2e @smoke @negative @security
  Scenario Outline: [510.1] Refuse each file tool for a bucket with no policy
    Given bucket "locked" has the file "a.bin"
    When "user_a" calls <tool> with valid arguments for "a.bin" in bucket "locked"
    Then the tool result is an error that says "do not permit <operation> for this user"
    And the tool result names the bucket "locked"
    And the stub receives no request
    And "a.bin" still has its version

    Examples:
      | tool          | operation |
      | upload_file   | upload    |
      | list_files    | list      |
      | download_file | download  |
      | delete_file   | remove    |

  @e2e @smoke @positive
  Scenario: [510.2] Permit the four operations with a policy for any signed-in user
    When "user_a" calls upload_file with bucket "invoices", name "a.bin" and the bytes 00 FF 10
    Then the result has an object ID, a version ID and size 3
    When "user_b" calls list_files with bucket "invoices"
    Then the result has the name "a.bin" and that version ID
    When "user_b" calls download_file with that object ID and version ID
    Then contentBase64 decodes to the bytes 00 FF 10
    When "user_b" calls delete_file with that object ID and version ID
    Then the tool result is not an error
    And the stub has no version of "a.bin"

  @e2e @critical @negative @security
  Scenario Outline: [510.3] Refuse an operation that no policy of the bucket names
    Given bucket "reports" has the file "a.bin"
    When "user_a" calls <tool> with the IDs of "a.bin" in bucket "reports"
    Then the tool result is an error that says "do not permit <operation> for this user"
    And the stub receives no request
    When "user_a" calls list_files with bucket "reports"
    Then the result has the name "a.bin"

    Examples:
      | tool          | operation |
      | download_file | download  |
      | delete_file   | remove    |

  @e2e @critical @positive
  Scenario: [510.4] Permit a user to use its own folder with a folder policy on "sub"
    When "user_a" calls upload_file with bucket "home", name "user_a/docs/a.bin" and the bytes 00 FF 10
    Then the tool result is not an error
    When "user_a" calls list_files with bucket "home"
    Then the result has the name "user_a/docs/a.bin"
    When "user_a" calls download_file with the IDs of "user_a/docs/a.bin"
    Then contentBase64 decodes to the bytes 00 FF 10
    When "user_a" calls delete_file with the IDs of "user_a/docs/a.bin"
    Then the tool result is not an error
    And the stub has no version of "user_a/docs/a.bin"

  @e2e @critical @negative @security
  Scenario: [510.5] Refuse a file in the folder of another user
    Given bucket "home" has the file "user_b/b.bin"
    When "user_a" calls upload_file with bucket "home" and name "user_b/x.bin"
    Then the tool result is an error that says "do not permit upload for this user"
    And the stub receives no request
    When "user_a" calls download_file with the IDs of "user_b/b.bin"
    Then the tool result is an error that says "do not permit download for this user"
    And the stub receives 1 GET request for the object metadata and no download request
    When "user_a" calls delete_file with the IDs of "user_b/b.bin"
    Then the tool result is an error that says "do not permit remove for this user"
    And the stub receives 1 GET request for the object metadata and no DELETE request
    And no tool result contains "user_b"
    And "user_b/b.bin" still has its version

  @e2e @critical @negative @security
  Scenario Outline: [510.6] Refuse a file name that can leave the folder of the user
    When "user_a" calls upload_file with bucket "home" and name "<name>"
    Then the tool result is an error that names the argument "name"
    And the stub receives no request

    Examples:
      | name               |
      | user_a/../user_b/x |
      | user_a/./x         |
      | ../user_b/x        |

  @e2e @critical @negative @security @edge-case
  Scenario: [510.7] Refuse a file name with an empty or absent first folder
    When "user_a" calls upload_file with bucket "home" and name "/x"
    Then the tool result is an error that names the argument "name"
    And the stub receives no request
    When "user_a" calls upload_file with bucket "home" and name "user_a"
    Then the tool result is an error that says "do not permit upload for this user"
    And the stub receives no request

  @e2e @critical @positive @security
  Scenario: [510.8] Limit list_files to the folder of the user
    Given bucket "home" has the files "user_a/1.bin", "user_a/2.txt", "user_ab/3.bin", "user_b/user_a/4.bin" and "user_a"
    When "user_a" calls list_files with bucket "home"
    Then the result has only the names "user_a/1.bin" and "user_a/2.txt"
    And the result count is 2
    When "user_a" calls list_files with bucket "home" and filter "1.bin"
    Then the result has only the name "user_a/1.bin"
    When "user_a" calls list_files with bucket "home" and filter "user_b"
    Then the result has no file

  @e2e @regression @positive @edge-case
  Scenario: [510.9] Get each page of a folder with limit and cursor
    Given bucket "home" has the files "user_b/user_a/0.bin", "user_a/1.bin" and "user_a/2.bin" in this order
    When "user_a" calls list_files with bucket "home" and limit 1 until hasMore is false
    Then each call after the first sends the nextCursor of the previous result
    And the pages together have only the names "user_a/1.bin" and "user_a/2.bin"

  @e2e @critical @positive
  Scenario: [510.10] Share one folder between two users of one organization
    When "user_a" calls upload_file with bucket "shared", name "org_1/a.bin" and the bytes 00 FF 10
    Then the tool result is not an error
    When "user_c" calls list_files with bucket "shared"
    Then the result has the name "org_1/a.bin"
    When "user_c" calls download_file with the IDs of "org_1/a.bin"
    Then contentBase64 decodes to the bytes 00 FF 10

  @e2e @critical @negative @security
  Scenario: [510.11] Refuse a user of another organization for that folder
    Given bucket "shared" has the file "org_1/a.bin"
    When "user_b" calls upload_file with bucket "shared" and name "org_1/x.bin"
    Then the tool result is an error that says "do not permit upload for this user"
    When "user_b" calls list_files with bucket "shared"
    Then the result has no file
    When "user_b" calls download_file and delete_file with the IDs of "org_1/a.bin"
    Then each tool result is an error that says "for this user"
    And "org_1/a.bin" still has its version

  @e2e @critical @negative @security @edge-case
  Scenario Outline: [510.12] Refuse a user whose folder claim is absent or not valid
    Given bucket "shared" has the file "org_1/a.bin"
    And a signed-in user has the claim "app_metadata.org_id" with the value <value>
    When that user calls each of the four file tools for "org_1/a.bin" in bucket "shared"
    Then each tool result is an error that says "for this user"
    And the stub receives no request

    Examples:
      | value        |
      | absent       |
      | the number 1 |
      | ""           |
      | "."          |
      | ".."         |
      | "org_1/a"    |
      | "org_1\\a"   |

  @e2e @regression @positive @edge-case
  Scenario: [510.13] List the folders of more than one folder policy
    Given bucket "mixed" has the files "user_a/1.bin", "org_1/2.bin", "user_b/3.bin" and "org_2/4.bin"
    When "user_a" calls list_files with bucket "mixed"
    Then the result has only the names "user_a/1.bin" and "org_1/2.bin"
    When "user_a" calls list_files with bucket "mixed" and filter "2.bin"
    Then the result has only the name "org_1/2.bin"
    When bucket "mixed" also has the file "user_b/3.txt"
    And "user_a" calls list_files with bucket "mixed", limit 1 and the filters "user_b/3" and "user_b/9"
    Then each result has no file
    And the two results have the same hasMore and nextCursor
    And the stub receives no filter
    When a user with the subject "user_a" and no "app_metadata.org_id" claim calls list_files with bucket "mixed"
    Then the result has only the name "user_a/1.bin"

  @e2e @critical @positive
  Scenario: [510.14] Send each storage request to tenant "default"
    Given an entity in .apsorc has scopeBy "organizationId"
    When "user_a" calls each of the four file tools with valid arguments in bucket "invoices"
    Then no tool result is an error
    And the stub receives each request under "/tenants/default/"
    And each application token has tenantId "default" and subject "user_a"
    When a user with no tenant claim calls list_files with bucket "invoices"
    Then the tool result is not an error
    And the stub receives 1 request under "/tenants/default/"

  @e2e @regression @positive
  Scenario: [510.15] Keep create_file_link as an operator tool
    Given bucket "locked" has the file "a.bin"
    When "user_a" lists the tools with no "x-apso-operator-token" header
    Then the tools do not include "create_file_link"
    When the stub permits the operator token for tenant "default"
    And "user_a" calls create_file_link for "a.bin" in bucket "locked" with that operator token
    Then the tool result has "url"
    And each operator request has a path under "/tenants/default/"

  @e2e @regression @negative @security
  Scenario: [510.16] Return 401 for a request with no token
    When a client sends no credential to "/mcp"
    Then the response status is 401
    And the stub receives no request

  @e2e @regression @negative @security
  Scenario: [510.17] Serve no storage tool on "/mcp/internal"
    When I list the tools on "/mcp/internal" with the service API key
    Then the tools include no storage tool
    When I call list_files on "/mcp/internal" with bucket "invoices" and that key
    Then the call fails and the stub receives no request

  @api @regression @positive
  Scenario: [510.18] Give no Go tenant claim warning for storage
    Given .apsorc has language "go", the storage bucket "invoices" and an entity with scopeBy "userId"
    And the auth block maps no tenant claim
    When I run "apso generate --language go"
    Then the command exits 0
    And the output does not contain "storage tool"
    When I run "apso schema validate --local"
    Then the output does not contain "storage tool"

  @e2e @critical @security
  Scenario: [510.19] Prove the storage policy rules with "apso test access"
    Given the Go project of this feature and an empty database in DATABASE_URL
    When I run "apso test access --json" in that project
    Then the command exits 0
    And the lines for rules "R36", "R37" and "R38" have the result "pass"
    When the generated policy check permits each call
    And I run "apso test access --json" in that project
    Then the command exits 1
    And the lines for rules "R36" and "R38" have the result "FAIL"

  @api @regression @positive
  Scenario: [510.20] List the storage policy rules with status "enforced" for Go
    When the access suite reads src/lib/access/rules.json
    Then rules "R36", "R37" and "R38" have status "enforced" for "go"
    And each of these rules has a Go removal in scripts/access-mutations.mjs

  @e2e @critical @negative @security
  Scenario: [510.21] Send no file request when the object lookup fails
    Given bucket "home" has the file "user_a/a.bin"
    When the stub answers the object metadata request with status 404
    And "user_a" calls download_file and delete_file with the IDs of "user_a/a.bin"
    Then each tool result is an error that says "HTTP 404"
    When the stub answers the object metadata request with an object that has no name
    And "user_a" calls download_file and delete_file with the IDs of "user_a/a.bin"
    Then each tool result is an error that says "Storage request failed."
    And the stub receives no download request and no DELETE request
    And "user_a/a.bin" still has its version

  @e2e @critical @negative @security
  Scenario: [510.22] Return no file list that the service cannot check
    When the stub answers the list request with a body that has no objects array
    And "user_a" calls list_files with bucket "home"
    Then the tool result is an error that says "Storage request failed."
    When the stub answers the list request with an object that has no name and the ID "hidden-object"
    And "user_a" calls list_files with bucket "home"
    Then the tool result is an error that says "Storage request failed."
    And no tool result contains "hidden-object"

  @e2e @regression @positive @edge-case
  Scenario: [510.23] Permit all files when one of the policies is for any signed-in user
    Given bucket "open" has the files "user_a/1.bin" and "user_b/2.bin"
    When "user_a" calls list_files with bucket "open"
    Then the result has the names "user_a/1.bin" and "user_b/2.bin"
    When "user_a" calls download_file with the IDs of "user_b/2.bin"
    Then the tool result is not an error
    And the stub receives no object metadata request
