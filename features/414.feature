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

  Scenario: [414.4] An entity scoped by its own id
    Given an entity with "scopeBy": "id" and a caller with the tenant "org_a"
    When the caller reads the row "org_b"
    Then the service refuses the read
    And a create sets the id to "org_a"
