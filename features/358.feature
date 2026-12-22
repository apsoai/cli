@issue-358
Feature: Revoke the platform session on apso logout
  As a developer who uses the Apso CLI
  I want apso logout to end my session on the platform
  So that nobody can use the old token after I log out

  Background:
    Given the platform API URL is "https://api.test"
    And APSO_TOKEN is not set
    And the credentials file has access token "token-1" and email "user@example.com"
    And the active workspace is "my-team" with id "7"

  @api @smoke @positive
  Scenario: [358.1] Revoke the stored token and clear local credentials
    Given the platform answers "POST /api/auth/cli/logout" with status 200 and body {"success": true}
    When I run "apso logout"
    Then the command exits with code 0
    And "POST /api/auth/cli/logout" is sent 1 time
    And the credentials file exists when "POST /api/auth/cli/logout" is sent
    And the credentials file does not exist
    And the global config has no "activeWorkspaceId", "activeWorkspaceSlug" or "activeWorkspaceName"
    And the CLI logs "Logged out from user@example.com"
    And the CLI prints no warning

  @api @critical @negative
  Scenario Outline: [358.2] Clear local credentials and print one warning line when the revoke call fails
    Given "POST /api/auth/cli/logout" fails with <failure>
    When I run "apso logout"
    Then the command exits with code 0
    And "POST /api/auth/cli/logout" is sent 1 time
    And the credentials file does not exist
    And the global config has no "activeWorkspaceId", "activeWorkspaceSlug" or "activeWorkspaceName"
    And the CLI prints 1 warning: "Platform session not revoked. Local credentials cleared."
    And the CLI logs "Logged out from user@example.com"

    Examples:
      | failure                |
      | status 401             |
      | status 404             |
      | status 500             |
      | status 200 and body {} |
      | a network error        |
      | a request timeout      |

  @api @regression @edge-case
  Scenario: [358.3] Make no revoke call when no credentials file exists
    Given no credentials file exists
    When I run "apso logout"
    Then the command exits with code 0
    And the CLI logs "Not logged in."
    And the CLI sends no HTTP request

  @api @critical @security
  Scenario: [358.4] Send the stored token only in the Authorization header of the revoke request
    Given the platform answers "POST /api/auth/cli/logout" with status 500 and message "Server error"
    When I run "apso logout"
    Then the only HTTP request is "POST /api/auth/cli/logout"
    And "POST /api/auth/cli/logout" carries the header "Authorization" "Bearer token-1"
    And the request URL and the request body do not contain "token-1"
    And the CLI output and the warning do not contain "token-1"

  @api @critical @security
  Scenario: [358.5] Revoke the stored token and not APSO_TOKEN
    Given APSO_TOKEN is "tok-ci"
    And the platform answers "POST /api/auth/cli/logout" with status 200 and body {"success": true}
    When I run "apso logout"
    Then "POST /api/auth/cli/logout" carries the header "Authorization" "Bearer token-1"
    And no request carries "tok-ci"
    And the credentials file does not exist

  @e2e @critical @security
  Scenario: [358.6] Reject the old token after logout
    Given a local HTTP platform that accepts "token-1" until it receives "POST /api/auth/cli/logout" with "token-1"
    When I run "apso logout"
    And I run "apso login --token token-1"
    Then the login command fails
    And the error message contains "Invalid token"
    And the credentials file does not exist

  @api @regression @edge-case
  Scenario: [358.7] Send the revoke request without a refresh when the stored token is near its expiry
    Given the stored access token expires in 1 minute
    And the platform answers "POST /api/auth/cli/logout" with status 200 and body {"success": true}
    When I run "apso logout"
    Then no request goes to "/api/auth/cli/refresh"
    And "POST /api/auth/cli/logout" is sent 1 time
    And the credentials file does not exist

  @api @critical @security
  Scenario: [358.8] Make no revoke call when APSO_TOKEN is the only credential
    Given no credentials file exists
    And APSO_TOKEN is "tok-ci"
    When I run "apso logout"
    Then the command exits with code 0
    And the CLI logs "Not logged in."
    And the CLI sends no HTTP request
