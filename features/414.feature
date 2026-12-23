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

  Scenario: [414.4] A tenant table and a user table, both with a text key
    Given a TypeScript service with "scopeBy": "id" on Organization and on User
    And "idIs": "tenant" on Organization and "idIs": "user" on User
    When a caller with the tenant "org_a" and the user id "user_1" sends requests
    Then the caller reads and writes only the Organization "org_a"
    And the caller reads and writes only the User "user_1"
