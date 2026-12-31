@issue-505
Feature: Correct entity tool check for a Go service without storage
  As a maintainer of the Apso CLI
  I want each auth-smoke case to generate its service from its own settings
  So that "[485.7]" reports the real behavior of a Go service without storage

  Background:
    Given the auth-smoke case "graphql-no-entity" has the top-level "http" value false
    And the auth-smoke case "storage-lifecycle" has no top-level "http" value
    And the entity "Invoice" of "storage-lifecycle" has the mcp value true
    And I run "node scripts/auth-smoke.mjs go graphql-no-entity storage-lifecycle"
    And the two cases use the same Go project

  @e2e @smoke @positive
  Scenario: [505.1] Call list_invoices on a Go service without storage after a case with http false
    Given the Go service of "storage-lifecycle" has no storage block
    When a user of tenant "org_a" lists the tools on "/mcp"
    Then the tools are only the entity tools of "Invoice"
    When the user calls the entity tool "list_invoices"
    Then the tool result is not an error
    And the result is an empty list
    And the check "[R23] [485.7] a user can call list_invoices" is ok

  @e2e @regression @edge-case
  Scenario: [505.2] Keep the settings of one case out of the next case
    Given the .apsorc of "graphql-no-entity" has the top-level "http" value false
    When "storage-lifecycle" generates its Go service without storage
    Then the .apsorc has no top-level "http" key
    And the .apsorc has the apiType "rest"
    And the .apsorc has the rootFolder "."

  @e2e @critical @negative @security
  Scenario: [505.3] Refuse a caller without a valid token on a Go service without storage
    Given the Go service of "storage-lifecycle" has no storage block
    When a client sends no credential to "/mcp"
    Then the response status is 401
    When a client sends the token "not-a-token" to "/mcp"
    Then the response status is 401

  @e2e @regression @edge-case
  Scenario: [505.4] Call list_invoices after storage is added to the Go service
    Given the Go service of "storage-lifecycle" has no storage block
    When I add the storage bucket "invoices" to the .apsorc
    And I run "apso generate"
    And I start the service
    And a user of tenant "org_a" calls the entity tool "list_invoices"
    Then the tool result is not an error
    And the result is an empty list
