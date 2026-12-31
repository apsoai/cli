@issue-467
Feature: Storage download and link commands for a linked service
  As a developer with a linked Apso service
  I want to download a file and create an expiring link from the CLI
  So that I can read and share stored files without a Cloudflare R2 key

  Background:
    Given a project linked to workspace "42" and service "my-api" with id "100"
    And a stored login with access token "token-1"
    And the platform API URL is "https://app.apso.cloud"
    And the bucket path is "/workspaces/42/services/100/environments/production/tenants/default/storage/buckets"
    And the platform server has the private bucket "invoices" with the file "2026/january.pdf"
    And the file has the bytes 00 FF 01 0D 0A

  @api @smoke @positive
  Scenario: [467.1] Download a file and get the same bytes
    When I run "apso storage download invoices 2026/january.pdf"
    Then the command exits with code 0
    And the local file "january.pdf" has the bytes 00 FF 01 0D 0A
    And 1 POST goes to the links route of the file on "https://api.apso.dev"
    And the POST body has the version id of the file and "expiresIn" 60
    And the output contains "january.pdf" and "5 bytes"

  @api @critical @positive
  Scenario: [467.2] Create a one-hour link for a file
    When I run "apso storage link invoices 2026/january.pdf --expires 1h"
    Then the command exits with code 0
    And 1 POST goes to the links route of the file on "https://api.apso.dev"
    And the POST body has the version id of the file and "expiresIn" 3600
    And the output contains the link that the platform server returned
    And the output contains "1h"

  @api @critical @positive
  Scenario: [467.3] Print the link result as JSON for the staging environment
    When I run "apso storage link invoices 2026/january.pdf --expires 1h --env staging --json"
    Then the command exits with code 0
    And the full output parses as one JSON object
    And "service" is "my-api", "environment" is "staging" and "tenant" is "default"
    And "bucket" is "invoices", "file" is "2026/january.pdf" and "expiresIn" is 3600
    And "url" is the link that the platform server returned
    And the path of each storage request contains "/environments/staging/"

  @api @critical @negative
  Scenario Outline: [467.4] Reject an expiry value that is not allowed
    When I run "apso storage link invoices 2026/january.pdf" with the arguments "<arguments>"
    Then the command exits with a non-zero status
    And the error message contains "--expires"
    And no storage request is sent

    Examples:
      | arguments      |
      | --expires 2h   |
      | --expires 3600 |
      |                |

  @api @critical @negative
  Scenario: [467.5] Report a file that does not exist and exit nonzero
    When I run "apso storage download invoices missing.pdf" and "apso storage link invoices missing.pdf --expires 1h"
    Then each command exits with a non-zero status
    And each error message contains "missing.pdf" and "invoices"
    And no POST request is sent
    And the local directory has no new file

  @api @critical @edge-case
  Scenario: [467.6] Remove the partial file after an interrupted download
    Given the platform server closes the connection after 2 of the 5 bytes
    When I run "apso storage download invoices 2026/january.pdf"
    Then the command exits with a non-zero status
    And the error message contains "stopped before the end"
    And the local directory has no new file

  @api @critical @security
  Scenario: [467.7] Refuse a link when the server denies access
    Given the platform server answers a POST to the links route with status 403
    When I run "apso storage link invoices 2026/january.pdf --expires 1h"
    Then the command exits with a non-zero status
    And the error message contains "Owner or Admin"
    And the POST is sent 1 time
    And the output does not contain "/storage/links/"

  @api @critical @security
  Scenario: [467.8] Refuse a download when the user is not a workspace Owner or Admin
    Given the platform server answers each storage request with status 403
    When I run "apso storage download invoices 2026/january.pdf"
    Then the command exits with a non-zero status
    And the error message contains "Owner or Admin"
    And the local directory has no new file

  @api @critical @security
  Scenario: [467.9] Complete a download and never print the 60-second link
    When I run "apso storage download invoices 2026/january.pdf" with and without "--json"
    And I run the same command while the link request fails
    Then no output and no error message contains "/storage/links/"
    And the request to the link carries no "Authorization" header
    And the crash report breadcrumbs contain no storage URL

  @api @critical @positive
  Scenario Outline: [467.10] Send the lifetime for each allowed expiry value
    When I run "apso storage link invoices 2026/january.pdf --expires <value>"
    Then the command exits with code 0
    And the POST body has "expiresIn" <seconds>

    Examples:
      | value | seconds |
      | 15m   | 900     |
      | 1h    | 3600    |
      | 1d    | 86400   |
      | 7d    | 604800  |

  @api @critical @positive
  Scenario: [467.11] Write the download to a selected path and print JSON
    When I run "apso storage download invoices 2026/january.pdf --out copy.pdf --env staging --json"
    Then the command exits with code 0
    And the full output parses as one JSON object
    And "service" is "my-api", "environment" is "staging" and "tenant" is "default"
    And "bucket" is "invoices", "file" is "2026/january.pdf" and "bytes" is 5
    And "path" is the absolute path of "copy.pdf"
    And the local file "copy.pdf" has the bytes 00 FF 01 0D 0A

  @api @critical @edge-case
  Scenario: [467.12] Select the file with the exact name from all result pages
    Given the first page has only the file "old/2026/january.pdf"
    And the second page has the file "2026/january.pdf"
    When I run "apso storage link invoices 2026/january.pdf --expires 1h"
    Then the command exits with code 0
    And the POST goes to the links route of the file "2026/january.pdf"

  @api @critical @edge-case
  Scenario: [467.13] Keep an existing local file until a full download replaces it
    Given the local file "january.pdf" has the text "old"
    When I run "apso storage download invoices 2026/january.pdf" without a terminal
    Then the command exits with a non-zero status
    And the error message contains "--yes"
    And no POST request is sent
    And the local file "january.pdf" has the text "old"
    When I run the same command with "--json" in a terminal
    Then the command exits with a non-zero status without a prompt
    And the error message contains "--yes"
    When I run the same command with "--yes" and the connection closes after 2 of the 5 bytes
    Then the command exits with a non-zero status
    And the local file "january.pdf" has the text "old"
    When I run the same command with "--yes" and the server sends all bytes
    Then the command exits with code 0
    And the local file "january.pdf" has the bytes 00 FF 01 0D 0A

  @api @critical @security
  Scenario: [467.14] Refuse a link that is not on the platform server
    Given the links route returns the URL "https://account.r2.cloudflarestorage.com/key"
    When I run "apso storage link invoices 2026/january.pdf --expires 1h" and "apso storage download invoices 2026/january.pdf"
    Then each command exits with a non-zero status
    And no output and no error message contains "cloudflarestorage"
    And no request goes to "https://account.r2.cloudflarestorage.com"
    And the local directory has no new file

  @api @critical @edge-case
  Scenario: [467.15] Stop a download that receives no bytes for 30 seconds
    Given the platform server sends 2 of the 5 bytes and then sends no more data
    When I run "apso storage download invoices 2026/january.pdf"
    And 30 seconds go by
    Then the command exits with a non-zero status
    And the local directory has no new file

  @api @critical @edge-case
  Scenario: [467.16] Remove the partial file when the user stops the command
    Given the platform server sends 2 of the 5 bytes and then waits
    When I run "apso storage download invoices 2026/january.pdf"
    And the process receives SIGINT
    Then the command exits with code 130
    And the local directory has no new file

  @api @critical @positive
  Scenario: [467.17] Print the target service and environment before each result
    When I run "apso storage download invoices 2026/january.pdf" and "apso storage link invoices 2026/january.pdf --expires 1h"
    Then the output of each command shows "my-api" and "production" before the first "january.pdf"

  @api @critical @negative
  Scenario Outline: [467.18] Report a link request that the server does not complete
    Given the platform server answers the link request with status <status>
    When I run "apso storage download invoices 2026/january.pdf"
    Then the command exits with a non-zero status
    And the link request is sent 1 time
    And no request goes to a redirect target
    And no output and no error message contains the redirect target
    And the local directory has no new file

    Examples:
      | status |
      | 302    |
      | 404    |
      | 503    |

  @api @critical @negative
  Scenario: [467.19] Report a bucket that does not exist
    When I run "apso storage download reports a.pdf" and "apso storage link reports a.pdf --expires 1h"
    Then each command exits with a non-zero status
    And each error message contains "reports" and "apso storage list"
    And no POST request is sent

  @api @critical @security
  Scenario Outline: [467.20] Refuse a default local name that is not a plain file name
    Given the platform server has the private bucket "invoices" with the file "<file>"
    When I run "apso storage download invoices" with the file argument "<file>"
    Then the command exits with a non-zero status
    And the error message contains "--out"
    And no POST request is sent

    Examples:
      | file            |
      | reports/        |
      | reports/..      |
      | reports/..\\a.pdf |

  @api @critical @positive
  Scenario: [467.21] Send the --tenant value in the tenant path segment
    When I run "apso storage download invoices 2026/january.pdf --tenant acme" and "apso storage link invoices 2026/january.pdf --expires 1h --tenant acme"
    Then the path of each storage request contains "/tenants/acme/storage/buckets"

  @api @critical @negative
  Scenario Outline: [467.22] Refuse a local path that cannot receive the file
    Given the local directory has the directory "reports" and no directory "missing"
    When I run "apso storage download invoices 2026/january.pdf --out <path>"
    Then the command exits with a non-zero status
    And the error message contains "<path>"
    And no POST request is sent

    Examples:
      | path              |
      | reports           |
      | missing/copy.pdf  |

  @api @critical @negative
  Scenario Outline: [467.23] Refuse a download with an incorrect byte count
    Given the object list gives the size 5 for the file
    And the platform server completes the response with <count> bytes
    When I run "apso storage download invoices 2026/january.pdf"
    Then the command exits with a non-zero status
    And the local directory has no new file

    Examples:
      | count |
      | 2     |
      | 9     |
