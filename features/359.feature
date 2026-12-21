@issue-359
Feature: Limit generated Python GraphQL requests
  As a developer with a generated Python service
  I want GraphQL requests to have depth and field limits
  So that one caller cannot request excessive work

  Background:
    Given a generated Python GraphQL service with limits depth 10, aliases 50 and root fields 50
    And the caller has valid credentials

  @api @smoke @positive
  Scenario: [359.1] Accept a normal query
    When the caller POSTs "{ projects { id title } }" to "/api/graphql"
    Then the response status is 200
    And the response has no "errors"
    And "data.projects" contains the fixture project

  @api @critical @negative @security
  Scenario: [359.2] Reject excessive depth before resolution
    Given the depth probe uses a recursive test type with the generated schema validation policy
    When the caller POSTs a valid query with measured depth 11 to "/api/graphql"
    Then the response has a GraphQL error that identifies the depth limit of 10
    And no resolver executes

  @api @critical @negative @security
  Scenario: [359.3] Reject excessive aliases before resolution
    When the caller POSTs a valid query with 51 aliases to "/api/graphql"
    Then the response has a GraphQL error that identifies the alias limit of 50
    And no resolver executes

  @api @critical @negative @security
  Scenario: [359.4] Reject excessive root fields before resolution
    When the caller POSTs a valid query with 51 root fields to "/api/graphql"
    Then the response has a GraphQL error that identifies the root field limit of 50
    And no resolver executes

  @api @regression @edge-case @positive
  Scenario: [359.5] Accept the depth boundary
    Given the depth probe uses a recursive test type with the generated schema validation policy
    When the caller POSTs a valid query with measured depth 10 to "/api/graphql"
    Then the response has no "errors"
    And the requested resolver executes

  @api @regression @edge-case @positive
  Scenario: [359.6] Accept the alias boundary
    When the caller POSTs a valid query with 50 aliases to "/api/graphql"
    Then the response has no "errors"
    And the response contains all 50 requested alias values

  @api @regression @edge-case @positive
  Scenario: [359.7] Accept the root field boundary
    When the caller POSTs a valid query with 50 root fields to "/api/graphql"
    Then the response has no "errors"
    And the requested resolver executes

  @e2e @regression @positive
  Scenario: [359.8] Generate documentation from the same limit defaults
    Given a version 2 .apsorc with language "python" and apiType "graphql"
    When I run "apso generate --skip-format"
    Then "app/autogen/README.md" names depth 10, aliases 50 and root fields 50
    And its defaults match the generated schema configuration
    And the generated dependency requires a patched Strawberry alias limiter
    And generation refuses an existing Strawberry requirement without a verified patched lower bound

  @api @critical @negative @security
  Scenario: [359.9] Apply root limits through fragments and mutations
    When the caller POSTs a mutation with 51 root fields in named and inline fragments to "/api/graphql"
    Then the response has a GraphQL error that identifies the root field limit of 50
    And no resolver executes