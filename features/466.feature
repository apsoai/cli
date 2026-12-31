@issue-466
Feature: Storage upload and files commands for a linked service
  As a developer with a linked Apso service
  I want to upload a file and list the files of a bucket from the CLI
  So that I can store files without a Cloudflare R2 key

  Background:
    Given a project linked to workspace "42" and service "my-api" with id "100"
    And a stored login with access token "token-1"
    And the platform API URL is "https://app.apso.cloud"
    And the bucket path is "/workspaces/42/services/100/environments/production/tenants/default/storage/buckets"
    And the platform server has the private bucket "invoices"
    And the upload path is the bucket path plus the bucket id and "/objects"
    And the local file "january.pdf" has the bytes 00 FF 01 0D 0A

  @api @smoke @positive
  Scenario: [466.1] Upload a local file to a bucket
    Given the local file "reports/january.pdf" has the bytes 00 FF 01 0D 0A
    When I run "apso storage upload invoices reports/january.pdf"
    Then the command exits with code 0
    And 1 POST goes to the upload path on "https://api.apso.dev"
    And the POST has the query value "name" "january.pdf"
    And the POST body has the bytes 00 FF 01 0D 0A
    And the POST carries the header "Authorization" "Bearer token-1"
    And the POST carries the header "X-Workspace-Id" "42"
    And the POST carries the header "Content-Type" "application/octet-stream"
    And the POST carries the header "X-File-Content-Type" "application/pdf"
    And the POST carries the header "X-File-Size" "5"
    And the POST carries a UUID in the header "X-Upload-Attempt-Id"
    And the output contains "january.pdf", "invoices" and "5 bytes"

  @api @critical @positive
  Scenario: [466.2] List the files of a bucket as JSON
    Given the bucket "invoices" has the files "2026/january.pdf" and "2026/february.pdf"
    When I run "apso storage files invoices --json"
    Then the command exits with code 0
    And the full output parses as one JSON object
    And "service" is "my-api", "environment" is "production" and "tenant" is "default"
    And "bucket" is "invoices"
    And "files" has the names "2026/january.pdf" and "2026/february.pdf" in that order
    And each file has "size", "mimeType", "modifiedAt" and "versionId"

  @api @critical @positive
  Scenario: [466.3] List the files from all result pages
    Given the first page has only the file "a.pdf" and the cursor "page-2"
    And the second page has only the file "b.pdf"
    When I run "apso storage files invoices"
    Then the command exits with code 0
    And the output contains "a.pdf" and "b.pdf"
    And the second object list request has the cursor of the first page

  @api @critical @positive
  Scenario: [466.4] Print the upload result as JSON
    When I run "apso storage upload invoices january.pdf --json"
    Then the command exits with code 0
    And the full output parses as one JSON object
    And "service" is "my-api", "environment" is "production" and "tenant" is "default"
    And "bucket" is "invoices", "file" is "january.pdf" and "bytes" is 5
    And "versionId" is the version id that the platform server returned

  @api @critical @positive
  Scenario: [466.5] Print the target service and environment before each result
    Given the bucket "invoices" has the file "january.pdf"
    When I run "apso storage upload invoices january.pdf" and "apso storage files invoices"
    Then the output of each command shows "my-api" and "production" before the first "january.pdf"

  @api @regression @positive
  Scenario: [466.6] Select the environment and the tenant with flags
    When I run "apso storage upload invoices january.pdf" and "apso storage files invoices" with "--env staging --tenant acme"
    Then the path of each storage request contains "/environments/staging/tenants/acme/storage/buckets"
    And the output of each command contains "staging" and "acme"

  @api @critical @negative
  Scenario Outline: [466.7] Refuse an upload when the local path is not a file
    Given the local directory has the directory "reports" and no file "missing.pdf"
    When I run "apso storage upload invoices <path>"
    Then the command exits with a non-zero status
    And the error message contains "<path>"
    And no storage request is sent

    Examples:
      | path        |
      | missing.pdf |
      | reports     |

  @api @critical @negative
  Scenario: [466.8] Report a quota error from the server and exit nonzero
    Given the platform server answers a POST to the upload path with status 409, the code "STORAGE_CAPACITY_EXCEEDED" and the message "Storage capacity exceeded"
    When I run "apso storage upload invoices january.pdf --json"
    Then the command exits with a non-zero status
    And the error message contains "Storage capacity exceeded"
    And the POST is sent 1 time
    And the standard output is empty

  @api @critical @edge-case
  Scenario: [466.9] Report an interrupted upload and exit nonzero
    Given the platform server closes the connection before it answers the POST
    When I run "apso storage upload invoices january.pdf"
    Then the command exits with a non-zero status
    And the error message contains "did not complete" and "Run the same command again"
    And the POST is sent 1 time
    And the output does not contain "Uploaded"

  @api @critical @edge-case
  Scenario: [466.10] Repeat an interrupted upload and keep one version
    Given the platform server stores the file and closes the connection before it answers the first POST
    When I run "apso storage upload invoices january.pdf" 2 times
    Then the first command exits with a non-zero status
    And the second command exits with code 0
    And each POST carries the same "X-Upload-Attempt-Id" value
    And the platform server has 1 version of "january.pdf"

  @api @critical @edge-case
  Scenario: [466.11] Use a new attempt for changed bytes and after a completed upload
    Given the platform server closes the connection before it answers the first POST
    When I run "apso storage upload invoices january.pdf"
    And I change the bytes of "january.pdf"
    And I run "apso storage upload invoices january.pdf" 2 times
    Then the last 2 commands exit with code 0
    And the 3 POST requests carry 3 different "X-Upload-Attempt-Id" values

  @api @critical @edge-case
  Scenario: [466.12] Use a new attempt when the server released the earlier attempt
    Given an earlier upload of "january.pdf" was interrupted
    And the platform server answers a POST with the earlier attempt with status 409 and the code "STORAGE_UPLOAD_ATTEMPT_RELEASED"
    When I run "apso storage upload invoices january.pdf"
    Then the command exits with code 0
    And 1 POST carries the earlier "X-Upload-Attempt-Id" value
    And 1 POST carries a new "X-Upload-Attempt-Id" value

  @api @critical @edge-case
  Scenario: [466.13] Report a repeated upload that is not the current version
    Given an earlier upload of "january.pdf" was interrupted after the server stored it
    And "january.pdf" in the bucket has a newer version from a different upload
    When I run "apso storage upload invoices january.pdf"
    Then the command exits with a non-zero status
    And the error message contains "newer version"
    When I run the same command again
    Then the command exits with code 0
    And the POST carries a new "X-Upload-Attempt-Id" value

  @api @regression @negative
  Scenario: [466.14] Refuse an upload to a bucket that is not in the selected environment
    Given the environment "staging" has no bucket "invoices"
    When I run "apso storage upload invoices january.pdf --env staging" and "apso storage files invoices --env staging"
    Then each command exits with a non-zero status
    And each error message contains "invoices" and "apso storage list"
    And no POST request is sent

  @api @critical @security
  Scenario Outline: [466.15] Refuse an upload when the server denies access
    Given the platform server answers a <method> storage request with status 403
    When I run "apso storage upload invoices january.pdf"
    Then the command exits with a non-zero status
    And the error message contains "Owner or Admin"
    And the POST is sent <posts> times
    And the output does not contain "Uploaded"

    Examples:
      | method | posts |
      | GET    | 0     |
      | POST   | 1     |

  @api @critical @security
  Scenario: [466.16] Refuse a file list when the server denies access
    Given the platform server answers each storage request with status 403
    When I run "apso storage files invoices --json"
    Then the command exits with a non-zero status
    And the error message contains "Owner or Admin"
    And the standard output is empty

  @api @critical @negative
  Scenario: [466.17] Refuse an upload and a file list when the login is expired
    Given the platform server answers each storage request with status 401
    And "POST /api/auth/cli/refresh" on "https://app.apso.cloud" answers with status 401
    When I run "apso storage upload invoices january.pdf" and "apso storage files invoices"
    Then each command exits with a non-zero status
    And each error message contains "apso login"
    And no POST request goes to the upload path

  @api @critical @negative
  Scenario Outline: [466.18] Report an upload that the server refuses
    Given the platform server answers a POST to the upload path with status <status> and the message "<message>"
    When I run "apso storage upload invoices january.pdf"
    Then the command exits with a non-zero status
    And the error message contains "<message>"
    And the POST is sent 1 time

    Examples:
      | status | message                    |
      | 409    | Upload already active      |
      | 413    | File too large             |
      | 415    | Content type denied        |
      | 503    | Storage upload unavailable |

  @api @critical @negative
  Scenario: [466.19] Report a failure when the response does not confirm the upload
    Given the platform server answers a POST to the upload path with status 200 and the body {}
    When I run "apso storage upload invoices january.pdf --json"
    Then the command exits with a non-zero status
    And the error message contains "unexpected"
    And the standard output is empty

  @api @critical @negative
  Scenario: [466.20] Print no partial list when a later page fails
    Given the first page has only the file "a.pdf" and the cursor "page-2"
    And the platform server answers the request for the cursor "page-2" with status 400
    When I run "apso storage files invoices --json"
    Then the command exits with a non-zero status
    And the standard output is empty

  @api @regression @edge-case
  Scenario: [466.21] List a bucket that has no files
    Given the bucket "invoices" has no files
    When I run "apso storage files invoices" and "apso storage files invoices --json"
    Then each command exits with code 0
    And the output of the first command contains "No files."
    And the output of the second command has an empty "files" list

  @api @regression @edge-case
  Scenario: [466.22] Upload an empty file
    Given the local file "empty.bin" has 0 bytes
    When I run "apso storage upload invoices empty.bin"
    Then the command exits with code 0
    And the POST carries the header "X-File-Size" "0"
    And the POST carries the header "X-File-Content-Type" "application/octet-stream"
    And the output contains "0 bytes"

  @api @regression @negative
  Scenario: [466.23] Refuse a local file name that the server would change
    Given the local file "a%20b.pdf" has the bytes 00 FF 01 0D 0A
    When I run "apso storage upload invoices a%20b.pdf"
    Then the command exits with a non-zero status
    And the error message contains "a%20b.pdf"
    And no storage request is sent

  @api @critical @security
  Scenario: [466.24] Complete an upload with no Cloudflare R2 key in the environment
    Given no environment variable has a name that contains "R2" or "CLOUDFLARE"
    When I run "apso storage upload invoices january.pdf" without a terminal
    Then the command exits with code 0
    And the output does not contain "R2" or "Cloudflare"

  @api @critical @negative
  Scenario: [466.25] Tell the user to wait when an earlier upload is active
    Given the platform server answers a POST to the upload path with status 409 and the message "Upload already active"
    When I run "apso storage upload invoices january.pdf" 2 times
    Then each command exits with a non-zero status
    And each error message contains "30 seconds"
    And each POST carries the same "X-Upload-Attempt-Id" value

  @api @critical @negative
  Scenario: [466.26] Send no file when the CLI cannot keep the attempt
    Given the path "storage-uploads" in the global configuration directory is a file
    When I run "apso storage upload invoices january.pdf"
    Then the command exits with a non-zero status
    And no POST request is sent

  @api @regression @edge-case
  Scenario: [466.27] Discard an attempt that belongs to a different upload
    Given the platform server answers the first POST with status 409 and the message "Retry binding conflicts"
    When I run "apso storage upload invoices january.pdf" 2 times
    Then the first command exits with a non-zero status
    And the second command exits with code 0
    And the 2 POST requests carry 2 different "X-Upload-Attempt-Id" values

  @api @regression @edge-case
  Scenario Outline: [466.28] Stop when the object list has an incorrect cursor
    Given each object list page has only the file "a.pdf" and "hasMore" true
    And the "nextCursor" value of each page is <cursor>
    When I run "apso storage files invoices --json"
    Then the command exits with a non-zero status
    And the error message contains "unexpected"
    And the standard output is empty

    Examples:
      | cursor   |
      | null     |
      | "same-1" |
