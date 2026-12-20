@issue-356
Feature: JSON output for an empty workspace in apso projects
  As a CLI user who parses JSON output
  I want apso projects --json to print an empty JSON array when a workspace has no services
  So that a JSON parser does not fail on plain text output

  @api @smoke @positive @edge-case
  Scenario: [356.1] Print an empty JSON array when the workspace has no services
    Given credentials.isValid() returns true
    And workspace "932b7e38" resolves to id "42"
    And workspace "42" has no services
    When I run `apso projects --json -w 932b7e38`
    Then the command exits with code 0
    And trimmed stdout is "[]"

  @api @critical @positive
  Scenario: [356.2] Print a JSON array when the workspace has one service
    Given credentials.isValid() returns true
    And workspace "932b7e38" resolves to id "42"
    And workspace "42" has one service with id "100" and slug "cli-audit-ts"
    When I run `apso projects --json -w 932b7e38`
    Then the command exits with code 0
    And stdout parses as a JSON array with length 1
    And element 0 has id "100" and slug "cli-audit-ts"

  @api @critical @positive
  Scenario: [356.3] Print the plain text message for an empty workspace without --json
    Given credentials.isValid() returns true
    And workspace "932b7e38" resolves to id "42"
    And workspace "42" has no services
    When I run `apso projects -w 932b7e38`
    Then the command exits with code 0
    And trimmed stdout is 'No services found in workspace "932b7e38".'

  @api @critical @negative
  Scenario: [356.4] Reject the command when local credentials are missing or expired
    Given credentials.isValid() returns false
    When I run `apso projects --json -w 932b7e38`
    Then the command exits with a non-zero code
    And the error message is "Not logged in. Run 'apso login' first."
    And the command does not call workspacesApi.get
    And the command does not call servicesApi.list
