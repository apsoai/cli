Feature: A tenant table can use the organization ID of the sign-in as its key (apsoai/cli#414)

  Scenario: [414.1] A text key in Python
    Given an entity with "primaryKeyType": "text" and an entity linked to it
    When I generate a Python service
    Then the id and the link key are strings in the path, the request and the response

  Scenario: [414.2] A text key in Go
    Given an entity with "primaryKeyType": "text" and an entity linked to it
    When I generate a Go service
    Then the id and the link key are strings in the path, the request and the response

  Scenario: [414.3] A text key in TypeScript that is not a UUID
    Given an entity with "primaryKeyType": "text"
    When a caller creates a row with the id "org_abc"
    Then the create check accepts the id

  Scenario: [414.4] A tenant table and a user table, both scoped by their own id
    Given a TypeScript service with "scopeBy": "id" on Organization and on User
    And "tenantTable": true on Organization only
    When a caller with the tenant "org_a" and the user id "user_1" sends requests
    Then the caller reads and writes only the Organization "org_a"
    And the caller reads and writes only the User "user_1"

  Scenario: [414.5] A user table keeps its meaning
    Given a TypeScript service with "scopeBy": "id" on User and no other setting
    When I generate the service
    Then the output is identical to the output of CLI 1.7.0

  Scenario: [414.6] A case that is not clear
    Given a TypeScript service with "scopeBy": "id" on Organization and no other setting
    And an entity that is scoped by its link to Organization
    When I run "apso generate"
    Then it stops and tells me to set "tenantTable" on Organization

  Scenario: [414.7] The setting on a wrong entity
    Given an entity with "tenantTable": true that is not scoped by its id
    When I run "apso generate"
    Then it stops with an error
