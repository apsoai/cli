@issue-478
Feature: Storage bucket access setting for a linked service
  As a workspace Owner or Admin with a linked Apso service
  I want to change a storage bucket to public or private access from the CLI
  So that no bucket becomes public without my explicit approval

  Background:
    Given a project linked to workspace "42" and service "my-api" with id "100"
    And a stored login with access token "token-1"
    And the platform API URL is "https://app.apso.cloud"
    And the bucket path is "/workspaces/42/services/100/environments/production/tenants/default/storage/buckets"
    And the approval path is the bucket path plus "/id-invoices/public-read-approval"
    And the platform server has the private bucket "invoices" with id "id-invoices"
    And "stdin.isTTY" is true, "stdout.isTTY" is true, and "CI" and "APSO_NONINTERACTIVE" are unset

  @api @smoke @positive
  Scenario: [478.1] Change a bucket to public access after confirmation
    Given "inquirer.prompt" returns true
    When I run "apso storage access invoices --public"
    Then the command exits with code 0
    And "inquirer.prompt" is called 1 time with "default" false
    And the prompt message contains "bucket setting", "invoices", "my-api", "production" and "default"
    And the prompt message contains "public read access"
    And 1 POST goes to the approval path on "https://api.apso.dev"
    And the POST carries the header "Authorization" "Bearer token-1"
    And the POST body is {}
    And the output contains "bucket setting", "invoices" and "public"

  @api @critical @positive
  Scenario: [478.2] Change a bucket to public access with --yes and no prompt
    Given stdin is not a TTY
    When I run "apso storage access invoices --public --yes"
    Then the command exits with code 0
    And "inquirer.prompt" is not called
    And 1 POST goes to the approval path on "https://api.apso.dev"

  @api @critical @positive
  Scenario: [478.3] Change a bucket to private access without confirmation
    Given the platform server has the public bucket "invoices" with id "id-invoices"
    And stdin is not a TTY
    When I run "apso storage access invoices --private"
    Then the command exits with code 0
    And "inquirer.prompt" is not called
    And 1 PATCH goes to the bucket path plus "/id-invoices" on "https://api.apso.dev"
    And the PATCH body is {"isPublic": false}
    And no POST request is sent
    And the output contains "bucket setting", "invoices" and "private"

  @api @regression @positive
  Scenario Outline: [478.4] Print the bucket setting as JSON
    When I run "apso storage access invoices <flags> --json"
    Then the command exits with code 0
    And the full output parses as one JSON object
    And "service" is "my-api", "environment" is "production" and "tenant" is "default"
    And "bucket.name" is "invoices" and "bucket.isPublic" is <is_public>

    Examples:
      | flags          | is_public |
      | --public --yes | true      |
      | --private      | false     |

  @api @regression @positive
  Scenario: [478.5] Select the environment and the tenant with flags
    When I run "apso storage access invoices --public --yes --env staging --tenant acme"
    Then the command exits with code 0
    And the path of each storage request contains "/environments/staging/tenants/acme/storage/buckets"
    And the output contains "staging" and "acme"

  @api @critical @negative
  Scenario: [478.6] Keep the bucket setting when the user declines the prompt
    Given "inquirer.prompt" returns false
    When I run "apso storage access invoices --public"
    Then the command exits with code 0
    And the output contains "Cancelled."
    And no POST request is sent
    And no PATCH request is sent

  @api @critical @negative
  Scenario Outline: [478.7] Refuse a public access change without --yes when the terminal is not interactive
    Given the terminal condition is "<condition>"
    When I run "apso storage access invoices --public"
    Then the command exits with code 2
    And the error message contains "Running non-interactively"
    And the error message contains "--yes"
    And "inquirer.prompt" is not called
    And no POST request is sent

    Examples:
      | condition             |
      | stdin.isTTY=false     |
      | stdout.isTTY=false    |
      | CI=true               |
      | APSO_NONINTERACTIVE=1 |

  @api @critical @security
  Scenario: [478.8] Refuse an access change when the user is not a workspace Owner or Admin
    Given the platform server answers each storage request with status 403
    When I run "apso storage access invoices --public --yes" and "apso storage access invoices --private"
    Then each command exits with a non-zero status
    And each error message contains "Owner or Admin"
    And no POST request is sent
    And no PATCH request is sent

  @api @critical @security
  Scenario: [478.9] Report a failure when the server denies the public approval
    Given the platform server answers a GET to the bucket path with the bucket "invoices"
    And the platform server answers a POST to the approval path with status 403
    When I run "apso storage access invoices --public --yes --json"
    Then the command exits with a non-zero status
    And the error message contains "Owner or Admin"
    And the POST is sent 1 time
    And the standard output is empty

  @api @regression @negative
  Scenario: [478.10] Refuse a change when the bucket name does not exist
    When I run "apso storage access Invoices --public" and "apso storage access Invoices --private"
    Then each command exits with a non-zero status
    And each error message contains "Invoices" and "apso storage list"
    And "inquirer.prompt" is not called
    And no POST request is sent
    And no PATCH request is sent

  @api @regression @negative
  Scenario: [478.11] Refuse a change when the login is expired
    Given the platform server answers each storage request with status 401
    And "POST /api/auth/cli/refresh" on "https://app.apso.cloud" answers with status 401
    When I run "apso storage access invoices --public --yes" and "apso storage access invoices --private"
    Then each command exits with a non-zero status
    And each error message contains "apso login"
    And no POST request goes to the approval path
    And no PATCH request is sent

  @api @regression @edge-case
  Scenario: [478.12] Refuse the command when both --public and --private are present
    When I run "apso storage access invoices --public --private --yes"
    Then the command exits with a non-zero status
    And the error message contains "--public" and "--private"
    And no storage request is sent

  @api @regression @edge-case
  Scenario: [478.13] Refuse the command when --public and --private are both absent
    When I run "apso storage access invoices --yes"
    Then the command exits with a non-zero status
    And the error message contains "--public" and "--private"
    And no storage request is sent

  @api @regression @edge-case
  Scenario: [478.14] Refuse a change when the bucket is archived
    Given the bucket "invoices" has the archive date "2026-12-01T00:00:00.000Z"
    When I run "apso storage access invoices --public" and "apso storage access invoices --private"
    Then each command exits with a non-zero status
    And each error message contains "invoices" and "archived"
    And "inquirer.prompt" is not called
    And no POST request is sent
    And no PATCH request is sent

  @api @critical @negative
  Scenario: [478.15] Send a change one time when the server reports a storage failure
    Given the platform server answers each access change with status 503 and the message "Storage unavailable"
    When I run "apso storage access invoices --public --yes" and "apso storage access invoices --private"
    Then each command exits with a non-zero status
    And each error message contains "Storage unavailable"
    And the POST is sent 1 time
    And the PATCH is sent 1 time
    And the output does not contain "bucket setting"

  @api @critical @security
  Scenario Outline: [478.16] Report a failure when the response does not confirm the change
    Given the platform server answers the access change with status 200 and the bucket id "<id>" and isPublic <is_public>
    When I run "apso storage access invoices <flags> --json"
    Then the command exits with a non-zero status
    And the error message contains "unexpected"
    And the standard output is empty

    Examples:
      | flags          | id          | is_public |
      | --public --yes | id-invoices | false     |
      | --public --yes | id-other    | true      |
      | --private      | id-invoices | true      |
      | --private      | id-other    | false     |

  @api @regression @edge-case
  Scenario: [478.17] Send the approval when the bucket already has public access
    Given the platform server has the public bucket "invoices" with id "id-invoices"
    When I run "apso storage access invoices --public --yes"
    Then the command exits with code 0
    And 1 POST goes to the approval path on "https://api.apso.dev"
    And the output contains "bucket setting", "invoices" and "public"
