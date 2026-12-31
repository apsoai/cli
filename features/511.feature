@issue-511
Feature: Storage policies in generated Python services
  As a developer of a Python service with declared storage buckets
  I want the file tools to enforce the storage policies of .apsorc
  So that each user can use only the files that my policies permit

  Background:
    Given a generated Python service with a "jwt" auth block is running
    And .apsorc declares bucket "invoices" with no policies
    And bucket "shared" has a "signed-in" policy with operations "upload", "list", "download" and "remove"
    And bucket "readonly" has a "signed-in" policy with operations "list" and "download"
    And bucket "own" has a "folder" policy on claim "sub" with operations "upload", "list", "download" and "remove"
    And bucket "team" has a "folder" policy on claim "org_id" with operations "upload", "list", "download" and "remove"
    And APSO_STORAGE_CONFIG has each of these buckets
    And the storage API stub accepts only the tenant "default" in the path and in the application token
    And "user_a" and "user_b" are signed-in users with the claim "org_id" equal to "org_1"
    And "user_c" is a signed-in user with the claim "org_id" equal to "org_2"

  @e2e @smoke @negative @security
  Scenario Outline: [511.1] Refuse each file tool for a bucket with no policy
    Given bucket "invoices" has the file "user_a/a.bin"
    When "user_a" calls <tool> with bucket "invoices" and valid arguments
    Then the tool result is an error that says 'No storage policy of bucket "invoices" permits the operation "<operation>".'
    And the stub receives no request

    Examples:
      | tool          | operation |
      | upload_file   | upload    |
      | list_files    | list      |
      | download_file | download  |
      | delete_file   | remove    |

  @e2e @smoke @positive
  Scenario: [511.2] Permit upload, list, download and remove with a "signed-in" policy
    When "user_a" calls upload_file with bucket "shared", name "a.bin" and the bytes [0, 255, 128]
    Then the tool result is not an error
    When "user_b" calls list_files with bucket "shared"
    Then the result has the file "a.bin"
    When "user_b" calls download_file with the objectId and versionId of "a.bin"
    Then contentBase64 decodes to the bytes [0, 255, 128]
    When "user_b" calls delete_file with that objectId and versionId
    Then the tool result has success true
    And the stub stores no file
    And the stub receives 4 requests

  @e2e @critical @negative @security
  Scenario Outline: [511.3] Refuse an operation that no policy of the bucket names
    Given bucket "readonly" has the file "a.bin"
    When "user_a" calls <tool> with bucket "readonly" and valid arguments
    Then the tool result is an error that says 'No storage policy of bucket "readonly" permits the operation "<operation>".'
    And the stub receives no request
    And the stub keeps the version of "a.bin"

    Examples:
      | tool        | operation |
      | upload_file | upload    |
      | delete_file | remove    |

  @e2e @critical @positive
  Scenario: [511.4] Permit a user to use its own folder with a folder policy on "sub"
    When "user_a" calls upload_file with bucket "own", name "user_a/2026/a.bin" and the bytes [1, 2]
    Then the tool result is not an error
    When "user_a" calls list_files with bucket "own"
    Then the result has only the file "user_a/2026/a.bin"
    When "user_a" calls download_file with the objectId and versionId of "user_a/2026/a.bin"
    Then contentBase64 decodes to the bytes [1, 2]
    When "user_a" calls delete_file with that objectId and versionId
    Then the tool result has success true

  @e2e @critical @negative @security
  Scenario: [511.5] Refuse a user for a file in the folder of a different user
    Given bucket "own" has the file "user_b/b.bin"
    When "user_a" calls upload_file with bucket "own" and name "user_b/x.bin"
    Then the tool result is an error that says 'The storage policies of bucket "own" do not permit the operation "upload" for this file.'
    And the stub receives no request
    When "user_a" calls download_file with the objectId and versionId of "user_b/b.bin"
    Then the tool result is an error that says 'The storage policies of bucket "own" do not permit the operation "download" for this file.'
    When "user_a" calls delete_file with the objectId and versionId of "user_b/b.bin"
    Then the tool result is an error that says 'The storage policies of bucket "own" do not permit the operation "remove" for this file.'
    And no tool result contains "user_b"
    And the stub receives no download request and no DELETE request
    And the stub keeps the version of "user_b/b.bin"

  @e2e @critical @negative @security @edge-case
  Scenario Outline: [511.6] Refuse a file name that is not in the folder of the user
    When "user_a" calls upload_file with bucket "own" and name "<name>"
    Then the tool result is an error that says "<text>"
    And the stub receives no request

    Examples:
      | name               | text                            |
      | user_a/../user_b/x | name must be                    |
      | user_a/./x         | name must be                    |
      | /x                 | name must be                    |
      | user_a             | do not permit the operation     |
      | user_ab/x          | do not permit the operation     |
      | USER_A/x           | do not permit the operation     |
      | x/user_a/y         | do not permit the operation     |

  @e2e @critical @positive @security
  Scenario: [511.7] Limit list_files to the folder of the user
    Given bucket "own" has the files "user_a/a.pdf", "user_a/b.txt", "user_ab/c.pdf" and "user_b/user_a/d.pdf"
    When "user_a" calls list_files with bucket "own"
    Then the result has only the files "user_a/a.pdf" and "user_a/b.txt"
    And the result has count 2
    And the stub receives 1 request with the query value "filter" equal to "user_a/"
    When "user_a" calls list_files with bucket "own" and filter ".pdf"
    Then the result has only the file "user_a/a.pdf"
    When "user_a" calls list_files with bucket "own" and filter "user_b/"
    Then the result has no file

  @e2e @regression @edge-case
  Scenario: [511.8] Keep the page cursor when a page has only files of other folders
    Given the first list response has only the file "user_b/user_a/d.pdf", hasMore true and nextCursor "a+b"
    And the second list response has only the file "user_a/a.pdf", hasMore false and nextCursor null
    When "user_a" calls list_files with bucket "own" and limit 1
    Then the result has no file, count 0, hasMore true and nextCursor "a+b"
    When "user_a" calls list_files with bucket "own", limit 1 and cursor "a+b"
    Then the result has only the file "user_a/a.pdf"
    And the stub receives 2 requests with the query value "filter" equal to "user_a/"

  @e2e @critical @positive
  Scenario: [511.9] Share one folder between two users of one organization
    When "user_a" calls upload_file with bucket "team", name "org_1/plan.pdf" and the bytes [7]
    Then the tool result is not an error
    When "user_b" calls list_files with bucket "team"
    Then the result has only the file "org_1/plan.pdf"
    When "user_b" calls download_file with the objectId and versionId of "org_1/plan.pdf"
    Then contentBase64 decodes to the bytes [7]

  @e2e @critical @negative @security
  Scenario: [511.10] Refuse a user of a different organization for the shared folder
    Given bucket "team" has the file "org_1/plan.pdf"
    When "user_c" calls upload_file with bucket "team" and name "org_1/x.pdf"
    Then the tool result is an error that says "do not permit the operation"
    When "user_c" calls download_file with the objectId and versionId of "org_1/plan.pdf"
    Then the tool result is an error that says "do not permit the operation"
    When "user_c" calls delete_file with the objectId and versionId of "org_1/plan.pdf"
    Then the tool result is an error that says "do not permit the operation"
    When "user_c" calls list_files with bucket "team"
    Then the result has no file
    And the stub keeps the version of "org_1/plan.pdf"

  @e2e @critical @negative @security @edge-case
  Scenario Outline: [511.11] Refuse a user whose token has no valid value for the folder claim
    Given bucket "team" has the file "org_1/plan.pdf"
    And a user token in which the claim "org_id" is <value>
    When that user calls each of the four file tools with bucket "team" and valid arguments
    Then each tool result is an error that says "for this user."
    And the stub receives no request

    Examples:
      | value         |
      | absent        |
      | null          |
      | the number 1  |
      | ["org_1"]     |
      | ""            |
      | "."           |
      | ".."          |
      | "org_1/x"     |
      | "org_1\\x"    |

  @e2e @critical @positive
  Scenario Outline: [511.12] Send each storage request to tenant "default"
    Given a user token in which the claim that auth.claims maps to the tenant is <value>
    When that user calls upload_file, list_files, download_file and delete_file with bucket "shared"
    Then no tool result is an error
    And each request path contains "/tenants/default/storage/buckets/"
    And each application token has tenantId "default"

    Examples:
      | value          |
      | "org_1"        |
      | absent         |
      | ".."           |
      | "1/storage?x"  |

  @e2e @critical @positive @edge-case
  Scenario: [511.13] Permit a call when one of the policies of the bucket permits it
    Given bucket "mixed" has a "folder" policy on claim "sub" with operations "upload" and "list"
    And bucket "mixed" has a "folder" policy on claim "org_id" with operation "list"
    And bucket "mixed" has a "signed-in" policy with operation "download"
    And bucket "mixed" has the files "user_a/a.pdf", "org_1/b.pdf" and "user_b/c.pdf"
    When "user_a" calls list_files with bucket "mixed"
    Then the result has only the files "user_a/a.pdf" and "org_1/b.pdf"
    When "user_a" calls list_files with bucket "mixed" and filter "b.pdf"
    Then the result has only the file "org_1/b.pdf"
    And each list request has the query value "filter" equal to "user_a/" or "org_1/"
    When "user_a" calls download_file with the objectId and versionId of "user_b/c.pdf"
    Then the tool result is not an error
    When "user_a" calls upload_file with bucket "mixed" and name "org_1/x.pdf"
    Then the tool result is an error that says "do not permit the operation"

  @e2e @critical @negative @security
  Scenario Outline: [511.14] Refuse a download and a removal when the service cannot read the file name
    Given bucket "own" has the file "user_a/a.bin"
    And the stub answers the object metadata request with <answer>
    When "user_a" calls download_file and delete_file with the objectId and versionId of "user_a/a.bin"
    Then each tool result is an error that says "<text>"
    And the stub receives no download request and no DELETE request

    Examples:
      | answer                             | text                       |
      | status 404                         | Storage returned HTTP 404. |
      | status 403                         | Storage returned HTTP 403. |
      | status 200 and the body {}         | Storage request failed.    |
      | status 200 and the object name 7   | Storage request failed.    |

  @e2e @regression @positive @security
  Scenario: [511.15] Keep create_file_link as an operator tool
    Given bucket "invoices" has the file "a.bin"
    When "user_a" lists the tools on "/mcp" with no "x-apso-operator-token" header
    Then the tools do not include "create_file_link"
    When a user with no tenant claim calls create_file_link for "a.bin" with a permitted operator token
    Then the tool result has "url" and expiresIn 3600
    And the link request path contains "/tenants/default/storage/buckets/"
    And the link request has the header "Authorization" equal to "Bearer " and the operator token

  @e2e @regression @negative @security
  Scenario: [511.16] Return 401 for a request with no token
    When a client sends no credential to "/mcp"
    Then the response status is 401
    And the stub receives no request

  @e2e @regression @negative @security
  Scenario: [511.17] Serve no storage tool on "/mcp/internal"
    Given an entity in .apsorc has mcp set to true
    When I list the tools on "/mcp/internal" with the service API key
    Then the tools do not include a storage tool
    When I call list_files on "/mcp/internal" with bucket "shared" and that key
    Then the tool result is an error that says "Unknown tool list_files"
    And the stub receives no request

  @api @regression @edge-case
  Scenario: [511.18] Show no storage warning for a Python provider with no tenant claim
    Given a Python .apsorc with bucket "shared" and an auth provider that maps no tenant claim
    When I run "apso schema validate --local"
    Then the output does not contain "the storage tools need one"
    When I run "apso generate --skip-format"
    Then the output does not contain "the storage tools need one"
    Given an entity in .apsorc has the scopeBy value "organizationId"
    When I run "apso schema validate --local"
    Then the output contains "has no tenant claim, but" and "is tenant-scoped"

  @e2e @critical @positive
  Scenario: [511.19] Prove the storage policy rules with "apso test access"
    Given a Postgres database answers at DATABASE_URL
    When I run "apso test access --json" in the Python project
    Then the command exits with code 0
    And rules "R36", "R37" and "R38" have the result "pass" and 1 or more cases
    And each of these rules has status "enforced" for "python" in src/lib/access/rules.json

  @e2e @regression @positive
  Scenario Outline: [511.20] Read a folder claim by its exact name or by its path
    Given bucket "<bucket>" has a "folder" policy on claim "<claim>" with operation "upload"
    And a user token has <content>
    When that user calls upload_file with bucket "<bucket>" and name "org_1/a.bin"
    Then the tool result is not an error
    When that user calls upload_file with bucket "<bucket>" and name "org_2/a.bin"
    Then the tool result is an error that says "do not permit the operation"

    Examples:
      | bucket     | claim                    | content                                    |
      | nested     | app_metadata.org_id      | the object app_metadata with org_id "org_1" |
      | namespaced | https://apso.test/org_id | the claim of that exact name with "org_1"  |

  @e2e @regression @positive @edge-case
  Scenario: [511.21] Send no metadata request when a "signed-in" policy also permits the operation
    Given bucket "both" has a "folder" policy on claim "sub" with operation "download"
    And bucket "both" has a "signed-in" policy with operation "download"
    And bucket "both" has the file "user_b/b.bin"
    When "user_a" calls download_file with the objectId and versionId of "user_b/b.bin"
    Then the tool result is not an error
    And the stub receives 1 request

  @e2e @critical @security @edge-case
  Scenario: [511.22] Use only the folder policies whose claim has a valid value
    Given bucket "mixed" has a "folder" policy on claim "sub" with operations "upload" and "list"
    And bucket "mixed" has a "folder" policy on claim "org_id" with operation "list"
    And bucket "mixed" has the files "user_a/a.pdf" and "org_1/b.pdf"
    And a token of "user_a" has no claim "org_id"
    When "user_a" calls list_files with bucket "mixed" and that token
    Then the result has only the file "user_a/a.pdf"

  @e2e @critical @negative @security
  Scenario: [511.23] Tell a user with two folders nothing about the files of other folders
    Given bucket "mixed" has a "folder" policy on claim "sub" and on claim "org_id" with operation "list"
    And bucket "mixed" has the files "user_a/org_2/acme-", "org_2/acme-1.pdf" and "org_2/acme-2.pdf"
    When "user_a" calls list_files with bucket "mixed", limit 2 and filter "org_2/acme-"
    Then the result has count 1, hasMore false and nextCursor null
    When "user_a" calls list_files with bucket "mixed", limit 2 and filter "org_2/none-"
    Then the result has count 0, hasMore false and nextCursor null
    And no list request has the filter of the caller

  @e2e @regression @positive @edge-case
  Scenario Outline: [511.24] Give each file of two folders one time
    Given bucket "mixed" has 3 files in "user_a/", 4 files in "org_1/" and 1 file in "org_2/"
    And the platform accepts a cursor only with the filter and the limit of its page
    When "user_a" calls list_files with bucket "mixed" and limit <limit> until hasMore is false
    Then the pages have each of the 7 files in "user_a/" and "org_1/" one time
    And no page has more than <limit> files

    Examples:
      | limit |
      | 1     |
      | 2     |
      | 3     |
      | 4     |
      | 50    |

  @e2e @negative @security @edge-case
  Scenario Outline: [511.25] Refuse a cursor that is not a cursor of the user
    When "user_a" calls list_files with bucket "mixed" and cursor "<cursor>"
    Then the tool result is an error that says "cursor must be nextCursor of the previous page"
    And the stub receives no request

    Examples:
      | cursor    |
      | x         |
      | org_2/    |
      | org_2/abc |
      | /         |
      | user_a    |

  @e2e @regression @positive @edge-case
  Scenario: [511.26] Keep the page size of the caller in each folder
    Given bucket "mixed" has 49 files in "user_a/" and 200 files in "org_1/"
    And the platform accepts a cursor only with the filter and the limit of its page
    When "user_a" calls list_files with bucket "mixed" and limit 50 until hasMore is false
    Then the 5 pages have 49, 50, 50, 50 and 50 files
    And each list request has the query value "limit" equal to "50"
