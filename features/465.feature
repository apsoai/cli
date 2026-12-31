@issue-465
Feature: Storage bucket commands for a linked service
  As a developer with a linked Apso service
  I want to create and list storage buckets from the CLI
  So that I can use file storage without a Cloudflare R2 key

  Background:
    Given a project linked to workspace "42" and service "my-api" with id "100"
    And a stored login with access token "token-1"
    And the platform API URL is "https://app.apso.cloud"
    And the bucket path is "/workspaces/42/services/100/environments/production/tenants/default/storage/buckets"

  @api @smoke @positive
  Scenario: [465.1] Create a private bucket for the linked service
    Given the platform server answers a POST to the bucket path with status 201 and the private bucket "invoices"
    When I run "apso storage create invoices"
    Then the command exits with code 0
    And 1 POST goes to the bucket path on "https://api.apso.dev"
    And the POST carries the header "Authorization" "Bearer token-1"
    And the POST body is {"name": "invoices", "isPublic": false}
    And the output contains "invoices" and "private"
    And "apso storage create invoices --private" sends the same POST body

  @api @critical @positive
  Scenario: [465.2] List the buckets of the linked service as JSON
    Given the platform server answers a GET to the bucket path with the buckets "invoices" and "reports"
    When I run "apso storage list --json"
    Then the command exits with code 0
    And the full output parses as one JSON object
    And "service" is "my-api", "environment" is "production" and "tenant" is "default"
    And "buckets" has the names "invoices" and "reports" in that order

  @api @critical @positive
  Scenario: [465.3] Print the target service and environment before each result
    Given the platform server has the private bucket "invoices"
    When I run "apso storage list" and "apso storage create invoices"
    Then the output of each command shows "my-api" and "production" before the first "invoices"

  @api @critical @positive
  Scenario: [465.4] Send the tenant "default" when the --tenant flag is absent
    When I run "apso storage list" and "apso storage create invoices"
    Then the path of each storage request contains "/tenants/default/storage/buckets"

  @api @critical @positive
  Scenario: [465.5] Send the --tenant value in the tenant path segment
    When I run "apso storage list --tenant acme" and "apso storage create invoices --tenant acme"
    Then the path of each storage request contains "/tenants/acme/storage/buckets"
    And the file ".apso/link.json" is unchanged

  @api @regression @positive
  Scenario: [465.6] Select the staging environment with the --env flag
    When I run "apso storage list --env staging" and "apso storage create invoices --env staging"
    Then the path of each storage request contains "/environments/staging/"
    And each storage request goes to "https://api.apso.dev"
    And the output of each command contains "staging"

  @api @critical @edge-case
  Scenario: [465.7] Repeat a create and keep one bucket
    Given the platform server returns the same bucket id for each create of "invoices"
    When I run "apso storage create invoices --json" 2 times
    Then each command exits with code 0
    And each output has the same "bucket.id"
    And "apso storage list --json" returns 1 bucket

  @api @critical @negative
  Scenario: [465.8] Refuse a create when the login is expired
    Given the platform server answers a POST to the bucket path with status 401
    And "POST /api/auth/cli/refresh" on "https://app.apso.cloud" answers with status 401
    When I run "apso storage create invoices"
    Then the command exits with a non-zero status
    And the error message contains "apso login"
    And the output does not contain "is ready"

  @api @regression @negative
  Scenario: [465.9] Refuse a list for an environment that does not exist
    Given the platform server answers a GET for the environment "staging" with status 404
    When I run "apso storage list --env staging"
    Then the command exits with a non-zero status
    And the error message contains "my-api", "staging" and "apso env list"

  @api @critical @security
  Scenario: [465.10] Refuse a create when the server denies access
    Given the platform server answers a POST to the bucket path with status 403
    When I run "apso storage create invoices"
    Then the command exits with a non-zero status
    And the error message contains "Owner or Admin"
    And the POST is sent 1 time
    And the output does not contain "is ready"

  @api @critical @security
  Scenario: [465.11] Refuse a create for a tenant that the server does not accept
    Given the platform server answers a POST for the tenant "other" with status 404
    When I run "apso storage create invoices --tenant other"
    Then the command exits with a non-zero status
    And the error message contains "other" and "--tenant"
    And no request goes to the tenant "default"

  @api @critical @security
  Scenario: [465.12] Complete a create with no Cloudflare R2 key in the environment
    Given no environment variable has a name that contains "R2" or "CLOUDFLARE"
    And the platform server answers a POST to the bucket path with status 201 and the private bucket "invoices"
    When I run "apso storage create invoices" without a terminal
    Then the command exits with code 0
    And the output does not contain "R2" or "Cloudflare"

  @api @critical @negative
  Scenario: [465.13] Report a failure when the bucket exists with public access
    Given the platform server answers a POST to the bucket path with status 201 and the public bucket "invoices"
    When I run "apso storage create invoices"
    Then the command exits with a non-zero status
    And the error message contains "public"
    And no PATCH request is sent

  @api @critical @security
  Scenario Outline: [465.14] Refuse a tenant value that changes the request path
    When I run "apso storage list" with the --tenant value "<tenant>"
    Then the command exits with a non-zero status
    And the error message contains "--tenant"
    And no storage request is sent

    Examples:
      | tenant |
      | .      |
      | ..     |
      |        |

  @api @critical @security
  Scenario Outline: [465.15] Send the login only to the platform server that matches the API URL
    Given the platform API URL is "<api_url>"
    And APSO_SERVER_URL is "<server_url>"
    When I run "apso storage list"
    Then the storage requests go to "<target>"

    Examples:
      | api_url                        | server_url            | target                       |
      | https://app.staging.apso.cloud |                       | https://api.staging.apso.dev |
      | https://app.apso.cloud/        |                       | https://api.apso.dev         |
      | https://app.apso.cloud         | http://127.0.0.1:4010 | http://127.0.0.1:4010        |
      | https://unknown.example        |                       | no server                    |

  @api @critical @edge-case
  Scenario: [465.16] Use the linked workspace when APSO_WORKSPACE_ID names a different one
    Given the environment sets APSO_WORKSPACE_ID to "77"
    When I run "apso storage list"
    Then the storage request path starts with "/workspaces/42/"
    And the storage request carries the header "X-Workspace-Id" "42"

  @api @critical @negative
  Scenario: [465.17] Report a platform server that has no storage routes
    Given the platform server answers each storage request with status 404 and a message that starts with "Cannot "
    When I run "apso storage list" and "apso storage create invoices"
    Then each command exits with a non-zero status
    And each error message contains "storage is not available on this platform server"

  @api @critical @negative
  Scenario: [465.18] Send a create one time when the server reports a storage failure
    Given the platform server answers a POST to the bucket path with status 503 and the message "Storage unavailable"
    When I run "apso storage create invoices"
    Then the command exits with a non-zero status
    And the error message contains "Storage unavailable"
    And the POST is sent 1 time
    And the output does not contain "is ready"

  @api @critical @security
  Scenario Outline: [465.19] Refuse a linked workspace id that changes the request path
    Given the file ".apso/link.json" has the workspaceId "<workspace_id>"
    When I run "apso storage list" and "apso storage create invoices"
    Then each command exits with a non-zero status
    And each error message contains "apso link"
    And no storage request is sent

    Examples:
      | workspace_id |
      | ..           |
      | 42/../7      |
      |              |
