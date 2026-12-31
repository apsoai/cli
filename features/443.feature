@issue-443
Feature: Clerk OAuth membership permissions in generated Go middleware
  As a developer who generates a Go service
  I want runtime tests for Clerk membership permissions
  So that admin delete access follows the verified membership

  Background:
    Given generated Go middleware uses the Clerk provider
    And the "Invoice" entity permits delete for "admin"
    And the Go test replaces "http.DefaultTransport" with a mock Clerk transport

  @api @smoke @positive
  Scenario: [443.1] Allow admin delete with an exact admin membership
    Given a signed roleless OAuth token has subject "user_1" and organization "org_1"
    And its audience matches the configured Clerk audience
    And Clerk returns one "org:admin" membership for "user_1" in "org_1"
    When the Go test authenticates the token and checks Invoice delete permission
    Then the membership request URL is "https://api.clerk.com/v1/organizations/org_1/memberships?user_id=user_1"
    And the membership request has "Authorization" equal to "Bearer mock-secret"
    And AuthContext has user ID "user_1"
    And AuthContext has workspace ID "org_1"
    And AuthContext has organization ID "org_1"
    And AuthContext has no token roles
    And Invoice delete permission is allowed

  @api @critical @negative
  Scenario: [443.2] Refuse admin delete with a member membership
    Given the valid roleless OAuth token identifies "user_1" in "org_1"
    And Clerk returns one "org:member" membership for "user_1" in "org_1"
    When the Go test authenticates the token and checks Invoice delete permission
    Then the membership request count is 1
    And Invoice delete permission is refused

  @api @critical @security
  Scenario Outline: [443.3] Refuse admin delete when membership access fails
    Given the valid roleless OAuth token identifies "user_1" in "org_1"
    And membership access has condition "<condition>"
    When the Go test authenticates the token and checks Invoice delete permission
    Then Invoice delete permission is refused
    And the membership request count is <count>

    Examples:
      | condition                 | count |
      | CLERK_SECRET_KEY is absent | 0     |
      | Clerk returns HTTP 500    | 1     |
      | Clerk transport fails     | 1     |

  @api @critical @security
  Scenario: [443.4] Refuse a token with an incorrect audience before membership access
    Given the signed roleless OAuth token has audience "other-api"
    And the configured Clerk audience is "api"
    When the Go test authenticates the token
    Then the response status is 401
    And the membership request count is 0

  @api @critical @edge-case
  Scenario: [443.5] Refuse membership access for an organization outside granted_orgs
    Given the valid roleless OAuth token identifies "user_1" in "org_1"
    And its "granted_orgs" contains only organization "org_2"
    When the Go test authenticates the token and checks Invoice delete permission
    Then the membership request count is 0
    And Invoice delete permission is refused

  @api @critical @edge-case
  Scenario Outline: [443.6] Refuse admin delete for an inexact membership response
    Given the valid roleless OAuth token identifies "user_1" in "org_1"
    And Clerk returns "<response>"
    When the Go test authenticates the token and checks Invoice delete permission
    Then the membership request count is 1
    And Invoice delete permission is refused

    Examples:
      | response                                             |
      | one org:admin membership for user_1 in org_2           |
      | one org:admin membership for user_2 in org_1           |
      | two org:admin memberships for user_1 in org_1          |

  @api @regression @negative
  Scenario: [443.7] Preserve the member role from the token without membership access
    Given the valid OAuth token identifies "user_1" in "org_1"
    And its "o.rol" claim is "member"
    And Clerk would return an "org:admin" membership
    When the Go test authenticates the token and checks Invoice delete permission
    Then AuthContext has token role "member"
    And the membership request count is 0
    And Invoice delete permission is refused

  @api @regression @positive
  Scenario: [443.8] Install Go before the CI runtime tests
    When the test reads ".github/workflows/unitTests.yml"
    Then the workflow has an "actions/setup-go" step before "npm run test"
    And the step selects an explicit Go version compatible with the test module
