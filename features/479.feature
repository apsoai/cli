@issue-479
Feature: Storage file removal for a linked service
  As a workspace Owner or Admin with deploy access to a linked Apso service
  I want to remove one file from a storage bucket from the CLI
  So that I can delete a stored file without a Cloudflare R2 key

  Background:
    Given a project linked to workspace "42" and service "my-api" with id "100"
    And a stored login with access token "token-1"
    And the platform API URL is "https://app.apso.cloud"
    And the bucket path is "/workspaces/42/services/100/environments/production/tenants/default/storage/buckets"
    And the platform server has the private bucket "invoices" with the file "2026/january.pdf"
    And the removal path is the bucket path plus the bucket id, "/objects/" and the file id
    And "stdin.isTTY" is true, "stdout.isTTY" is true, and "CI" and "APSO_NONINTERACTIVE" are unset

  @api @smoke @positive
  Scenario: [479.1] Remove one file after confirmation
    Given "inquirer.prompt" returns true
    When I run "apso storage rm invoices 2026/january.pdf"
    Then the command exits with code 0
    And "inquirer.prompt" is called 1 time with "default" false
    And the prompt message contains "file", "2026/january.pdf", "invoices", "my-api", "production" and "default"
    And the prompt message contains "all its versions"
    And 1 DELETE goes to the removal path on "https://api.apso.dev"
    And the DELETE has the query value "version" "all"
    And the DELETE carries the header "Authorization" "Bearer token-1"
    And the output contains "Removed the file", "2026/january.pdf" and "invoices"

  @api @critical @positive
  Scenario: [479.2] Remove one file with --yes and no prompt
    Given stdin is not a TTY
    When I run "apso storage rm invoices 2026/january.pdf --yes"
    Then the command exits with code 0
    And "inquirer.prompt" is not called
    And 1 DELETE goes to the removal path on "https://api.apso.dev"

  @api @regression @positive
  Scenario: [479.3] Print the removal result as JSON
    When I run "apso storage rm invoices 2026/january.pdf --yes --json"
    Then the command exits with code 0
    And the full output parses as one JSON object
    And "service" is "my-api", "environment" is "production" and "tenant" is "default"
    And "bucket" is "invoices", "file" is "2026/january.pdf" and "removed" is true

  @api @regression @positive
  Scenario: [479.4] Select the environment and the tenant with flags
    When I run "apso storage rm invoices 2026/january.pdf --yes --env staging --tenant acme"
    Then the command exits with code 0
    And the path of each storage request contains "/environments/staging/tenants/acme/storage/buckets"
    And the output contains "staging" and "acme"

  @api @critical @negative
  Scenario: [479.5] Keep the file when the user declines the prompt
    Given "inquirer.prompt" returns false
    When I run "apso storage rm invoices 2026/january.pdf"
    Then the command exits with code 0
    And the output contains "Cancelled."
    And no DELETE request is sent

  @api @critical @negative
  Scenario Outline: [479.6] Refuse a removal without --yes when the terminal is not interactive
    Given the terminal condition is "<condition>"
    When I run "apso storage rm invoices 2026/january.pdf"
    Then the command exits with code 2
    And the error message contains "Running non-interactively"
    And the error message contains "--yes"
    And "inquirer.prompt" is not called
    And no DELETE request is sent

    Examples:
      | condition             |
      | stdin.isTTY=false     |
      | stdout.isTTY=false    |
      | CI=true               |
      | APSO_NONINTERACTIVE=1 |

  @api @critical @edge-case
  Scenario Outline: [479.7] Refuse a removal when the file argument is absent or empty
    When I run "apso storage rm" with the arguments "<arguments>"
    Then the command exits with a non-zero status
    And the error message contains "file" and "does not remove a bucket"
    And no storage request is sent

    Examples:
      | arguments         |
      | invoices --yes    |
      | invoices "" --yes |

  @api @critical @security
  Scenario: [479.8] Do not read the file argument from standard input
    Given stdin is a pipe that contains "2026/january.pdf"
    When I run "apso storage rm invoices --yes"
    Then the command exits with a non-zero status
    And the error message contains "file"
    And no storage request is sent

  @api @critical @security
  Scenario Outline: [479.9] Refuse a removal when the user has no write access to the service
    Given the platform server answers a <method> storage request with status 403
    When I run "apso storage rm invoices 2026/january.pdf --yes --json"
    Then the command exits with a non-zero status
    And the error message contains "Owner or Admin" and "deploy access"
    And the DELETE is sent <deletes> times
    And the standard output is empty

    Examples:
      | method | deletes |
      | GET    | 0       |
      | DELETE | 1       |

  @api @regression @negative
  Scenario: [479.10] Refuse a removal when the bucket does not exist
    When I run "apso storage rm reports 2026/january.pdf"
    Then the command exits with a non-zero status
    And the error message contains "reports" and "apso storage list"
    And "inquirer.prompt" is not called
    And no DELETE request is sent

  @api @regression @negative
  Scenario: [479.11] Refuse a removal when the file does not exist
    Given the platform server has only the file "old/2026/january.pdf" in the bucket "invoices"
    When I run "apso storage rm invoices 2026/january.pdf"
    Then the command exits with a non-zero status
    And the error message contains "2026/january.pdf" and "invoices"
    And "inquirer.prompt" is not called
    And no DELETE request is sent

  @api @critical @edge-case
  Scenario: [479.12] Remove only the file with the exact name from all result pages
    Given the first page has only the file "old/2026/january.pdf"
    And the second page has the file "2026/january.pdf"
    When I run "apso storage rm invoices 2026/january.pdf --yes"
    Then the command exits with code 0
    And each object list request has "filter" "2026/january.pdf" and "limit" "1000"
    And the second object list request has the cursor of the first page
    And 1 DELETE request is sent
    And the DELETE goes to the removal path of the file "2026/january.pdf"

  @api @regression @negative
  Scenario: [479.13] Refuse a removal when the login is expired
    Given the platform server answers each storage request with status 401
    And "POST /api/auth/cli/refresh" on "https://app.apso.cloud" answers with status 401
    When I run "apso storage rm invoices 2026/january.pdf --yes"
    Then the command exits with a non-zero status
    And the error message contains "apso login"
    And no DELETE request is sent

  @api @critical @negative
  Scenario Outline: [479.14] Report a removal that the server does not complete
    Given the platform server answers each DELETE with status <status> and the message "<message>"
    When I run "apso storage rm invoices 2026/january.pdf --yes"
    Then the command exits with a non-zero status
    And the error message contains "<message>"
    And the output does not contain "Removed the file"

    Examples:
      | status | message                 |
      | 409    | Upload is still pending |
      | 503    | Storage unavailable     |

  @api @critical @security
  Scenario: [479.15] Report a failure when the response does not confirm the removal
    Given the platform server answers a DELETE with status 200 and the body {}
    When I run "apso storage rm invoices 2026/january.pdf --yes --json"
    Then the command exits with a non-zero status
    And the error message contains "unexpected"
    And the standard output is empty

  @api @critical @security
  Scenario Outline: [479.16] Refuse a server id that changes the request path
    Given the platform server returns the <kind> id "<id>"
    When I run "apso storage rm invoices 2026/january.pdf --yes"
    Then the command exits with a non-zero status
    And the error message contains "unexpected"
    And <lists> object list requests are sent
    And no DELETE request is sent

    Examples:
      | kind   | id | lists |
      | bucket | .. | 0     |
      | file   | .. | 1     |

  @api @critical @negative
  Scenario: [479.17] Refuse JSON output without --yes in a terminal
    When I run "apso storage rm invoices 2026/january.pdf --json"
    Then the command exits with a non-zero status
    And the error message contains "--yes"
    And "inquirer.prompt" is not called
    And the standard output is empty
    And no storage request is sent

  @api @regression @edge-case
  Scenario: [479.18] Refuse a removal when the bucket is archived
    Given the bucket "invoices" has the archive date "2026-12-01T00:00:00.000Z"
    When I run "apso storage rm invoices 2026/january.pdf --yes"
    Then the command exits with a non-zero status
    And the error message contains "invoices" and "apso storage list"
    And no DELETE request is sent

  @api @regression @edge-case
  Scenario Outline: [479.19] Stop when the object list has an incorrect cursor
    Given each object list page has only the file "old/2026/january.pdf" and "hasMore" true
    And the "nextCursor" value of each page is <cursor>
    When I run "apso storage rm invoices 2026/january.pdf --yes"
    Then the command exits with a non-zero status
    And the error message contains "unexpected"
    And no DELETE request is sent

    Examples:
      | cursor   |
      | null     |
      | "same-1" |
